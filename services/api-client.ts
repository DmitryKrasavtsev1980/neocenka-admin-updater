/**
 * HTTP-клиент для общения с data-server API
 *
 * Работает поверх очереди update_queue:
 *   claim → complete/release (+ heartbeat)
 * Аренда строки — 10 минут, три неудачные попытки → status=failed.
 */

import type {
  ClaimedAd,
  AdUpdateData,
  IpLockState,
  LightResult,
  QueueStats,
  SourceDomain,
  UpdateTaskDto,
  UpdateTaskStatus,
} from '../types';

// data-server региона (HTTPS + домен — иначе fetch уходит в блок по host_permissions)
const DEFAULT_API_URL = 'https://54.neocenka.ru/api';

class ApiClient {
  private baseUrl: string;

  constructor(baseUrl: string = DEFAULT_API_URL) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
  }

  setBaseUrl(url: string) {
    this.baseUrl = url.replace(/\/$/, '');
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, init);
    if (!response.ok) {
      throw new Error(`API error: ${response.status} ${response.statusText}`);
    }
    return response.json();
  }

  // ─── Задачи ───────────────────────────────────────────────

  /**
   * Создать задачу на обновление. Без saved_filter_id и filter_data —
   * складывает в очередь ВСЕ объявления (update_all).
   * kind: 'full' (полный парсинг, дефолт) | 'light' (лёгкая проверка).
   */
  async createTask(params: {
    name?: string;
    source?: SourceDomain;
    filter_data?: Record<string, unknown>;
    saved_filter_id?: number;
    kind?: 'full' | 'light';
  }): Promise<{ success: boolean; task: UpdateTaskDto; ads_found: number }> {
    return this.request('/update/tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
  }

  async listTasks(): Promise<{ data: UpdateTaskDto[] }> {
    return this.request('/update/tasks');
  }

  async getTaskStatus(id: number): Promise<{ task: UpdateTaskStatus }> {
    return this.request(`/update/tasks/${id}`);
  }

  async deleteTask(id: number): Promise<{ success: boolean }> {
    return this.request(`/update/tasks/${id}`, { method: 'DELETE' });
  }

  // ─── Очередь воркера ──────────────────────────────────────

  /**
   * Взять порцию объявлений в аренду (10 минут).
   * source: 'avito.ru' | 'cian.ru'; null/'' — не фильтровать.
   * kind: 'full' (полный парсинг, дефолт) | 'light' (лёгкая проверка) —
   * воркеры берут работу только своего kind, клейм атомарный (N воркеров
   * одного kind не дублируют карточки).
   */
  async claim(
    browserId: string,
    source: SourceDomain | null,
    limit: number,
    kind: 'full' | 'light' = 'full'
  ): Promise<ClaimedAd[]> {
    const data = await this.request<{ data: ClaimedAd[] }>('/update/claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        browser_id: browserId,
        source: source ?? undefined,
        limit: Math.min(Math.max(limit, 1), 100),
        kind,
      }),
    });
    return data.data || [];
  }

  /**
   * Завершение строк ЛЁГКОЙ проверки (kind=light) батчем.
   * Семантика как у lightcheck-report, но с жизненным циклом очереди:
   * active → обновить, closed → закрыть, не определено → вернуть в очередь,
   * изменение цены → сервер отдаёт карточку в полный парсинг сам.
   */
  async completeLight(
    browserId: string,
    results: LightResult[]
  ): Promise<{
    success: boolean;
    active: number;
    closed: number;
    released: number;
    changed_ids: number[];
    full_task_id: number | null;
  }> {
    return this.request('/update/complete-light', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ browser_id: browserId, results }),
    });
  }

  /**
   * Отметить строку очереди обработанной и записать данные в ads.
   * id — это queue_id, НЕ ad.id.
   */
  async complete(
    queueId: number,
    browserId: string,
    data: AdUpdateData
  ): Promise<{ success: boolean; ad_id: number }> {
    return this.request(`/update/complete/${queueId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ browser_id: browserId, ...data }),
    });
  }

  /**
   * Вернуть строку в очередь (ошибка парсинга). После 3 попыток — failed.
   */
  async release(
    queueId: number,
    browserId: string,
    error?: string
  ): Promise<{ success: boolean }> {
    return this.request(`/update/release/${queueId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ browser_id: browserId, error }),
    });
  }

  // ─── Сверка областей с площадками (ds#48) ─────────────────

  /** Забрать задачу сверки (атомарный claim на сервере) */
  async claimAuditTask(workerId: string): Promise<{
    id: number;
    area_id: number;
    area_name: string;
    polygon: [number, number][];
  } | null> {
    const r = await this.request<{ data: any }>('/areas/audit-tasks/claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worker_id: workerId }),
    });
    return r.data ?? null;
  }

  async finishAuditTask(id: number, status: 'done' | 'error', error?: string): Promise<any> {
    return this.request(`/areas/audit-tasks/${id}/finish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status, error: error || null }),
    });
  }

  async postSiteAudit(areaId: number, source: SourceDomain, urls: string[]): Promise<any> {
    const r = await this.request<{ data: any }>(`/areas/${areaId}/site-audit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source, urls }),
    });
    return r.data;
  }

  /**
   * Пульс воркера: продлевает аренду строк, которые он ещё держит,
   * и отчитывается по счётчикам. queue_ids обязательны для длинного парсинга —
   * иначе через 10 минут строку отберёт сосед.
   */
  async heartbeat(
    browserId: string,
    source: SourceDomain | null,
    stats: {
      processed: number;
      matched: number;
      errors: number;
      last_error?: string;
      /** Слот модема (A/B/...): топология «браузер → модем» на мониторинге */
      modem_slot?: string;
    },
    queueIds: number[] = []
  ): Promise<{ success: boolean; extended: number; config?: Record<string, unknown> }> {
    return this.request('/update/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        browser_id: browserId,
        source: source ?? undefined,
        queue_ids: queueIds,
        ...stats,
      }),
    });
  }

  /** Сводка по очереди: счётчики, кто держит аренды, протухшие */
  async getQueueStats(): Promise<QueueStats> {
    const data = await this.request<{ data: QueueStats }>('/update/queue-stats');
    return data.data;
  }

  // ─── Лок на смену IP ─────────────────────────────────────
  //
  // Пока один воркер крутит IP модема, у остальных на этом же модеме
  // обрываются запросы и сгорают попытки строк. Лок — per-modem:
  // воркеры на другом модеме работают, их лок не касается.

  /**
   * Попытаться взять лок на смену IP.
   * true — лок наш (или протух и перехвачен), false — его держит сосед.
   * modem — слот модема (A/B); без него общий лок (один модем).
   */
  async acquireIpLock(browserId: string, modem?: string): Promise<boolean> {
    const data = await this.request<{ acquired: boolean }>('/update/ip-lock/acquire', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ browser_id: browserId, modem: modem || undefined }),
    });
    return data.acquired === true;
  }

  /** Отпустить лок. Чужой лок сервер не трогает — безопасно звать всегда. */
  async releaseIpLock(browserId: string, modem?: string): Promise<void> {
    await this.request('/update/ip-lock/release', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ browser_id: browserId, modem: modem || undefined }),
    });
  }

  /** Кто сейчас держит лок и сколько ему осталось */
  async getIpLock(modem?: string): Promise<IpLockState> {
    const qs = modem ? `?modem=${encodeURIComponent(modem)}` : '';
    const data = await this.request<{ data: IpLockState }>(`/update/ip-lock${qs}`);
    return data.data;
  }

  /**
   * Сообщить о бане/капче площадки. Сервер отключает источник на N часов
   * и переключает остальных воркеров на соседний.
   */
  async reportBan(
    browserId: string,
    source: SourceDomain | null,
    reason: string
  ): Promise<{ success: boolean; disabled?: { source: string | null; disabledUntil: string | null } }> {
    return this.request('/update/report-ban', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ browser_id: browserId, source: source ?? undefined, reason }),
    });
  }

  /** Сообщить, что воркер упёрся в дневной кап площадки */
  async reportDailyCap(
    browserId: string,
    source: SourceDomain | null,
    used: number,
    cap: number
  ): Promise<{ success: boolean }> {
    return this.request('/update/report-daily-cap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ browser_id: browserId, source: source ?? undefined, used, cap }),
    });
  }

  /** Проверить доступность API */
  async healthCheck(): Promise<boolean> {
    try {
      const response = await fetch(`${this.baseUrl}/health`);
      return response.ok;
    } catch {
      return false;
    }
  }
}

export const apiClient = new ApiClient();
