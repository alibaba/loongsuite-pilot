import { ClientType, type AgentActivityEntry } from '../../types/index.js';
import { isQoderModelKey } from '../../../assets/hooks/qoder/hook-wakeup.mjs';
import { QoderModelCatalog, type Edition, type ModelNames } from './model-catalog.js';

const REFRESH_MS = 60_000;
const MAX_LATEST_DELAY_MS = 10 * 60_000;
const FIELDS = ['gen_ai.request.model', 'gen_ai.response.model'] as const;

function editionFor(type: ClientType | undefined): Edition | undefined {
  switch (type) {
    case ClientType.QoderCn:
    case ClientType.QoderCnHook:
    case ClientType.QoderWorkCN:
      return 'cn';
    case ClientType.Qoder:
    case ClientType.QoderCli:
    case ClientType.QoderCliHook:
    case ClientType.QoderApp:
    case ClientType.QoderIdea:
    case ClientType.QoderIdeaHook:
    case ClientType.QoderWork:
      return 'global';
  }
}

/** Resolve after native selection/usage pairing, before any output or masking. */
export class QoderModelDisplayNames {
  private readonly snapshots = new Map<Edition, { expires: number; names: Promise<ModelNames> }>();

  constructor(private readonly catalog: Pick<QoderModelCatalog, 'read'> = new QoderModelCatalog()) {}

  async apply(source: ClientType | undefined, entries: AgentActivityEntry[]): Promise<void> {
    // CN shares some event types with global clients. The registered input owns the edition.
    const edition = editionFor(source);
    if (!edition || !entries.some(entry => FIELDS.some(key => isQoderModelKey(entry[key])))) return;
    const now = Date.now();
    let snapshot = this.snapshots.get(edition);
    if (!snapshot || now >= snapshot.expires) {
      // Coalesce concurrent inputs, including misses. An unreadable catalog must
      // neither block the batch nor keep an old "latest" mapping indefinitely.
      snapshot = { expires: now + REFRESH_MS, names: this.catalog.read(edition).catch(() => new Map()) };
      this.snapshots.set(edition, snapshot);
    }
    const names = await snapshot.names;
    if (!names.size) return;
    for (const entry of entries) {
      for (const field of FIELDS) {
        const key = entry[field];
        if (!key) continue;
        const label = names.get(key);
        if (!label) continue;
        // A present-day picker is not evidence for a historical rolling alias.
        if (key.includes('_latest')) {
          const time = Number(entry.time_unix_nano) / 1e6;
          if (!Number.isFinite(time) || Math.abs(now - time) > MAX_LATEST_DELAY_MS) continue;
        }
        entry[field] = label;
      }
    }
  }
}
