import type { TaskMetadata } from '../../../normalization/task-attributes.js';
import { fetchBounded, readApiToken } from './http.js';
import { digest, object, safeScalar } from './records.js';
import type { JsonObject, MulticaInputConfig } from './types.js';

type TaskSnapshot = TaskMetadata & { issue?: string; origin: string; restricted: boolean };

function title(value: unknown): string | undefined {
  return typeof value === 'string' ? safeScalar(value)?.trim() || undefined : undefined;
}

function taskId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const id = value.trim();
  return id && id !== 'null' && /^[a-z0-9_-]+$/i.test(id) && safeScalar(id) === id ? id : undefined;
}

function taskLinks(row: JsonObject, collectTypes: boolean): TaskMetadata {
  const links: TaskMetadata = {};
  // The issue groups distinct AgentTasks, including reruns. It is independent of title collection.
  const main = taskId(row.issue_id) ?? taskId(row.main_task_id);
  if (main) links.mainTaskId = main;
  const attribution = object(row.attribution);
  const delegated = taskId(attribution.delegated_from_task_id) ?? taskId(attribution.delegated_by_task_id);
  // Retry, rerun and parent are explicit references, but do not assert an execution dependency.
  const other = new Set([attribution.retry_of_task_id, attribution.rerun_of_task_id, row.parent_task_id]
    .map(taskId).filter((id): id is string => !!id));
  if (delegated && collectTypes) {
    links.referenceTaskIds = [delegated, ...other];
    links.referenceTaskTypes = ['delegated_by', ...Array<string>(other.size).fill('unspecified')];
  } else if (delegated || other.size) {
    links.referenceTaskIds = delegated ? [...new Set([delegated, ...other])] : [...other];
  }
  return links;
}

// Share the credential boundary across workspaces and overlapping snapshots.
// A rotation mid-poll invalidates both the serving and the unfinished snapshot.
export class TaskSource {
  private readonly fingerprint: string;
  private valid = true;

  constructor(private readonly base: string, token: string) {
    this.fingerprint = digest(token);
  }

  matches(base: string | undefined, token: string): boolean {
    return this.valid && this.base === base && this.fingerprint === digest(token);
  }

  get active(): boolean { return this.valid; }

  async readToken(input: MulticaInputConfig): Promise<string> {
    const token = await readApiToken(input).catch(error => {
      this.valid = false;
      throw error;
    });
    if (!this.matches(input.ApiBase, token)) this.valid = false;
    return token;
  }
}

/** One workspace and polling cycle. Retain only explicit task links and display metadata. */
export class MulticaTasks {
  private readonly issues = new Map<string, string>();
  private readonly tasks = new Map<string, TaskSnapshot>();
  private refresh?: Promise<void>;
  private readonly snapshots = new Map<string, Promise<void>>();
  private readonly titles = new Map<string, Promise<void>>();

  constructor(
    private readonly workspace: string,
    private readonly input: MulticaInputConfig,
    readonly source: TaskSource,
    private readonly profileToken?: string,
    private readonly collectTypes = false,
  ) {}

  observe(type: string, value: unknown, origin = 'active_tasks'): void {
    const row = object(value);
    if (typeof row.id !== 'string' || !row.id || (row.workspace_id && row.workspace_id !== this.workspace)) return;
    const names = this.input.CollectEntityNames !== false;
    if (type === 'issue_snapshot' && names) {
      const name = title(row.title);
      if (name && !row.restricted) this.issues.set(row.id, name);
      else this.issues.delete(row.id);
    } else if (type === 'task_snapshot') {
      if (origin !== 'active_tasks' && this.tasks.get(row.id)?.restricted) return;
      const task: TaskSnapshot = { origin, restricted: !!row.restricted, ...(!row.restricted && taskLinks(row, this.collectTypes)) };
      if (names && !row.restricted) {
        // Only run_only Autopilot tasks snapshot their title here. Comment summaries can be private.
        const autopilot = row.kind === 'autopilot' && row.autopilot_run_id && !row.issue_id;
        task.name = title(row.issue_title) ?? (autopilot ? title(row.trigger_summary) : undefined);
        task.issue = taskId(row.issue_id);
      }
      this.tasks.set(row.id, task);
    }
  }

  // Pending SLS delivery skips collection. Reuse only those sources, never an
  // old credential's data or a row superseded by a fresh (possibly restricted) one.
  retainReplayed(previous: MulticaTasks, replayed: Set<string>): void {
    if (!replayed.size || previous.source !== this.source || !this.source.active || previous.workspace !== this.workspace) return;
    if (replayed.has('issues')) {
      for (const [id, title] of previous.issues) this.issues.set(id, title);
    }
    for (const [id, task] of previous.tasks) {
      if (replayed.has(task.origin) && (!this.tasks.has(id) || (task.restricted && task.origin === 'active_tasks'))) {
        this.tasks.set(id, task);
      }
    }
  }

  cached(id: string, needName: boolean): TaskMetadata | undefined {
    if (!this.source.active) return;
    const task = this.tasks.get(id);
    if (!task) return;
    const { issue, origin: _origin, restricted: _restricted, ...fields } = task;
    const name = fields.name ?? (issue ? this.issues.get(issue) : undefined);
    if (name) fields.name = name;
    else if (needName && issue) return; // Still need an issue lookup, even if links are cached.
    return name || fields.mainTaskId || fields.referenceTaskIds ? fields : undefined;
  }

  async resolve(id: string, needName: boolean): Promise<TaskMetadata | undefined> {
    if (!this.source.active) return;
    // A short CLI turn can finish before the next poll. Share concurrent refreshes
    // and remember misses until the next poll, including HTTP failures.
    if (!this.tasks.has(id)) {
      if (!this.snapshots.has(id)) {
        this.refresh ??= this.get('/api/agent-task-snapshot').then(rows => {
          if (Array.isArray(rows)) for (const row of rows) this.observe('task_snapshot', row);
        }).catch(() => undefined).finally(() => { this.refresh = undefined; });
        this.snapshots.set(id, this.refresh);
      }
      await this.snapshots.get(id);
    }
    const task = this.tasks.get(id);
    const issue = task?.issue;
    if (needName && !task?.name && issue && !this.issues.has(issue) && /^[a-z0-9_-]+$/i.test(issue)) {
      if (!this.titles.has(issue)) {
        this.titles.set(issue, this.get('/api/issues/' + encodeURIComponent(issue)).then(row => {
          if (object(row).id === issue) this.observe('issue_snapshot', row);
        }).catch(() => undefined));
      }
      await this.titles.get(issue);
    }
    // A failed title lookup must not discard references. Re-read after awaits in
    // case a later snapshot restricted the task while a request was in flight.
    return this.cached(id, false);
  }

  private async get(path: string): Promise<unknown> {
    const input = {...this.input, TimeoutMs: Math.min(this.input.TimeoutMs ?? 1000, 1000)};
    const token = this.profileToken ?? await this.source.readToken(input);
    if (!this.source.active) return;
    const response = await fetchBounded(this.input.ApiBase!.replace(/\/$/, '') + path, input, this.workspace, token);
    return JSON.parse(response.text);
  }
}
