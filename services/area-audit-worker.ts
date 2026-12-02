/**
 * Воркер сверки областей с площадками (ds#48) — роль расширения.
 *
 * Цикл: claim задачи area_audit_tasks с data-server → строит фильтры ИЗ
 * КООРДИНАТ области (Авито: drawId через saveDrawArea + /js/1/map/items;
 * Cian: in_polygon) → отправляет ссылки на сервер (сверка по URL) →
 * закрывает задачу. Работает в собственной фоновой вкладке, не мешая
 * воркерам парсинга.
 */

import { apiClient } from './api-client';

const CITY = 'novosibirsk';
const IDLE_WAIT_MS = 60_000;

export interface AuditProgress {
  running: boolean;
  stage: string;
  done: number;
  failed: number;
  lastResult: string;
}

interface AuditTask {
  id: number;
  area_id: number;
  area_name: string;
  polygon: [number, number][];
}

export class AreaAuditWorker {
  private running = false;
  private stopFlag = false;
  private tabId: number | null = null;
  private workerId = '';
  private progress: AuditProgress = { running: false, stage: 'остановлена', done: 0, failed: 0, lastResult: '' };
  private onUpdate: ((p: AuditProgress) => void) | null = null;

  onProgress(cb: (p: AuditProgress) => void) {
    this.onUpdate = cb;
  }

  getStats(): AuditProgress {
    return { ...this.progress };
  }

  stop() {
    this.stopFlag = true;
    this.progress.stage = 'остановка…';
    this.publish();
  }

  private publish() {
    this.progress.running = this.running;
    if (this.onUpdate) this.onUpdate(this.getStats());
    chrome.runtime.sendMessage({ type: 'AUDIT_PROGRESS', ...this.getStats() }).catch(() => {});
  }

  /** Пауза чанками: отзывчива к stop(). interruptible=false — досыпаем. */
  private async sleep(ms: number, interruptible = true): Promise<void> {
    const step = 1000;
    let left = ms;
    while (left > 0) {
      if (interruptible && this.stopFlag) return;
      await new Promise((r) => setTimeout(r, Math.min(step, left)));
      left -= step;
    }
  }

  private async ensureWorkerId(): Promise<void> {
    if (this.workerId) return;
    const st = await chrome.storage.local.get('auditWorkerId');
    if (st.auditWorkerId) {
      this.workerId = st.auditWorkerId as string;
    } else {
      this.workerId = 'audit-' + Math.random().toString(36).slice(2, 10);
      await chrome.storage.local.set({ auditWorkerId: this.workerId });
    }
  }

  async start(): Promise<{ ok: boolean; error?: string }> {
    if (this.running) return { ok: false, error: 'уже работает' };
    this.running = true;
    this.stopFlag = false;
    this.progress.stage = 'ждёт задачи сверки…';
    this.publish();

    try {
      await this.ensureWorkerId();
      while (!this.stopFlag) {
        let task: AuditTask | null = null;
        try {
          task = (await apiClient.claimAuditTask(this.workerId)) as AuditTask | null;
        } catch (e: any) {
          this.progress.stage = 'ошибка связи: ' + (e?.message || e);
          this.publish();
          await this.sleep(120_000);
          continue;
        }

        if (!task) {
          this.progress.stage = 'ожидание задач сверки…';
          this.publish();
          await this.sleep(IDLE_WAIT_MS);
          continue;
        }

        this.progress.stage = `сверка области «${task.area_name}»…`;
        this.publish();

        let ok = true;
        let err = '';
        try {
          await this.runAudit(task);
        } catch (e: any) {
          ok = false;
          err = e?.message || String(e);
        }

        try {
          await apiClient.finishAuditTask(task.id, ok ? 'done' : 'error', err || undefined);
        } catch (e: any) {
          console.error('[Audit] finish error:', e?.message || e);
        }

        if (ok) this.progress.done++; else this.progress.failed++;
        this.progress.stage = ok ? `задача #${task.id} готова · ${this.progress.lastResult}` : `задача #${task.id} — ошибка: ${err}`;
        this.publish();
        await this.closeTab();
      }
    } finally {
      this.running = false;
      this.stopFlag = false;
      this.progress.stage = 'остановлена';
      this.publish();
      await this.closeTab();
    }

    return { ok: true };
  }

  // ─── Обход площадок ───────────────────────────────────────

  private async runAudit(task: AuditTask): Promise<void> {
    let any = false;

    try {
      const paths = await this.auditAvito(task.polygon);
      const r = await apiClient.postSiteAudit(task.area_id, 'avito.ru', paths);
      this.progress.lastResult = `Авито: площадка ${r.on_site}, база ${r.in_base}, пропусков ${r.missing?.length ?? 0};`;
      any = true;
    } catch (e: any) {
      console.error('[Audit] avito:', e?.message || e);
    }

    try {
      const urls = await this.auditCian(task.polygon);
      const r = await apiClient.postSiteAudit(task.area_id, 'cian.ru', urls);
      this.progress.lastResult += ` Cian: площадка ${r.on_site}, база ${r.in_base}, пропусков ${r.missing?.length ?? 0}`;
      any = true;
    } catch (e: any) {
      console.error('[Audit] cian:', e?.message || e);
    }

    if (!any) {
      throw new Error('оба источника упали (см. логи расширения)');
    }
  }

  private ring(poly: [number, number][]): [number, number][] {
    const ring = poly.map(([lat, lng]) => [lng, lat] as [number, number]);
    const first = ring[0];
    const last = ring[ring.length - 1];
    if (first[0] !== last[0] || first[1] !== last[1]) ring.push([first[0], first[1]]);
    return ring;
  }

  private async openTab(url: string): Promise<number> {
    if (this.tabId != null) {
      await chrome.tabs.update(this.tabId, { url }).catch(() => {});
      return this.tabId;
    }
    const t = await chrome.tabs.create({ url, active: false });
    this.tabId = t.id!;
    return this.tabId;
  }

  private async closeTab(): Promise<void> {
    const id = this.tabId;
    this.tabId = null;
    if (id != null) {
      await chrome.tabs.remove(id).catch(() => {});
    }
  }

  private waitLoad(tabId: number, timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      };
      const listener = (id: number, info: chrome.tabs.TabChangeInfo) => {
        if (id === tabId && info.status === 'complete') finish();
      };
      chrome.tabs.onUpdated.addListener(listener);
      setTimeout(finish, timeoutMs);
      // Вкладка могла уже загрузиться до подписки
      chrome.tabs.get(tabId).then((t) => { if (t.status === 'complete') finish(); }).catch(() => finish());
    });
  }

  private async inTab<T>(tabId: number, func: (...args: any[]) => any, args: any[] = []): Promise<T> {
    const res = await chrome.scripting.executeScript({ target: { tabId }, func, args });
    return (res?.[0]?.result ?? null) as T;
  }

  /** Авито: drawId из полигона → карта с фильтром → все map/items. */
  private async auditAvito(poly: [number, number][]): Promise<string[]> {
    const ring = this.ring(poly);
    const lats = poly.map((p) => p[0]);
    const lngs = poly.map((p) => p[1]);
    const bbox = {
      latBottom: Math.min(...lats),
      latTop: Math.max(...lats),
      lonLeft: Math.min(...lngs),
      lonRight: Math.max(...lngs),
    };

    const tabId = await this.openTab(`https://www.avito.ru/${CITY}/kvartiry/prodam`);
    await this.waitLoad(tabId, 20000);
    await this.sleep(1500, false);

    const ringJson = JSON.stringify({ type: 'Polygon', coordinates: [ring] });
    const saveRes = await this.inTab<string>(tabId, async (rj: string) => {
      const body = btoa(unescape(encodeURIComponent(rj)));
      const r = await fetch('/web/1/saveDrawArea', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ drawArea: body }),
      });
      return await r.text();
    }, [ringJson]);

    let drawId: string | null = null;
    try { drawId = JSON.parse(saveRes).drawId; } catch { /* ниже ошибка */ }
    if (!drawId) throw new Error('drawId не получен: ' + String(saveRes).slice(0, 120));

    const mapB64 = btoa(JSON.stringify({ searchArea: bbox, zoom: 13 }));
    const mapUrl = `https://www.avito.ru/${CITY}/kvartiry/prodam/on-map-ASgBAgICAkSSA8YQqt8VAg`
      + `?context=H4sIAAAAAAAA_wFNALL_YToyOntzOjEzOiJsb2NhbFByaW9yaXR5IjtiOjA7czoxOiJ4IjtzOjE2OiJQSGc1WWtQSk5sU3lQTjFwIjtyfUiuN0EAAAA`
      + `&drawId=${drawId}&localPriority=0&map=${encodeURIComponent(mapB64)}`;

    await chrome.tabs.update(tabId, { url: mapUrl });
    await this.waitLoad(tabId, 20000);
    await this.sleep(8000, false);

    let baseItemsUrl = '';
    for (let i = 0; i < 15 && !baseItemsUrl; i++) {
      baseItemsUrl = await this.inTab<string>(tabId, () => {
        const es = performance.getEntriesByType('resource')
          .map((e) => (e as PerformanceResourceTiming).name)
          .filter((n) => n.includes('/js/1/map/items'));
        return es.length ? es[es.length - 1] : '';
      });
      if (!baseItemsUrl) await this.sleep(1000, false);
    }
    if (!baseItemsUrl) throw new Error('карта не отдала /map/items');

    const paths: string[] = [];
    let total = 0;
    for (let page = 1; page <= 60; page++) {
      const data = await this.inTab<any>(tabId, async (itemsUrl: string, p: number) => {
        const u = new URL(itemsUrl);
        u.searchParams.set('countAndItemsOnly', '1');
        u.searchParams.set('limit', '50');
        u.searchParams.set('page', String(p));
        const r = await fetch(u.toString(), { credentials: 'include' });
        if (!r.ok) return { error: 'http ' + r.status };
        return await r.json();
      }, [baseItemsUrl, page]);

      if (!data || data.error) break;
      total = data.totalCount ?? total;
      const arr = data.items || [];
      for (const it of arr) if (it.urlPath) paths.push(String(it.urlPath).split('?')[0]);
      if (arr.length === 0 || (total > 0 && paths.length >= total)) break;
      await this.sleep(1000, false);
    }

    this.progress.stage = `Авито: ${paths.length} из ${total}`;
    this.publish();
    return paths;
  }

  /** Cian: полигон из координат → ссылки объявлений постранично. */
  private async auditCian(poly: [number, number][]): Promise<string[]> {
    const ring = this.ring(poly);
    const lats = poly.map((p) => p[0]);
    const lngs = poly.map((p) => p[1]);
    const bbox = `${Math.min(...lats)}%2C${Math.min(...lngs)}%2C${Math.max(...lats)}%2C${Math.max(...lngs)}`;
    const inPoly = ring.map(([lng, lat]) => `${lng}_${lat}`).join('%2C');
    const baseUrl = `https://${CITY}.cian.ru/cat.php?bbox=${bbox}&deal_type=sale&engine_version=2`
      + `&in_polygon%5B1%5D=${inPoly}&object_type%5B0%5D=1&offer_type=flat`
      + `&polygon_name%5B1%5D=%D0%92%D1%8B%D0%B4%D0%B5%D0%BB%D0%B5%D0%BD%D0%BD%D0%B0%D1%8F+%D0%BE%D0%B1%D0%BB%D0%B0%D1%81%D1%82%D1%8C`
      + `&sort=creation_date_desc`;

    const ids = new Set<string>();
    for (let page = 1; page <= 10; page++) {
      const url = page === 1 ? baseUrl : baseUrl + '&p=' + page;
      const tabId = await this.openTab(url);
      await this.waitLoad(tabId, 20000);
      await this.sleep(9000, false);

      const found = await this.inTab<string>(tabId, () => {
        const links = Array.from(document.querySelectorAll('a[href*="/sale/flat/"]'))
          .map((a) => (a as HTMLAnchorElement).href.split('?')[0]);
        return JSON.stringify(Array.from(new Set(links)));
      });

      let added = 0;
      try {
        for (const u of JSON.parse(found || '[]')) {
          const m = String(u).match(/\/sale\/flat\/(\d+)/);
          if (m && !ids.has(m[1])) {
            ids.add(m[1]);
            added++;
          }
        }
      } catch { /* пустая страница */ }

      if (page > 1 && added === 0) break;
    }

    this.progress.stage = `Cian: ${ids.size} объявлений`;
    this.publish();
    return Array.from(ids).map((id) => `https://${CITY}.cian.ru/sale/flat/${id}/`);
  }
}
