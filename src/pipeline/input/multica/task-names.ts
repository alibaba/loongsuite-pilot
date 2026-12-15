import { fetchBounded } from './http.js';
import { object, safeScalar } from './records.js';
import type { MulticaInputConfig } from './types.js';

function title(value: unknown): string | undefined {
  return typeof value === 'string' ? safeScalar(value)?.trim() || undefined : undefined;
}

/** One workspace and polling cycle. Keep only display labels and issue references. */
export class MulticaTaskNames {
  private readonly issues = new Map<string, string>();
  private readonly tasks = new Map<string, { name?: string; issue?: string }>();
  private refresh?: Promise<void>;
  private readonly lookups = new Map<string, Promise<void>>();

  constructor(
    private readonly workspace: string,
    private readonly input: MulticaInputConfig,
    private readonly profileToken?: string,
  ) {}

  matchesSource(other: MulticaTaskNames): boolean {
    return this.input.ApiBase === other.input.ApiBase && this.profileToken === other.profileToken;
  }

  observe(type: string, value: unknown): void {
    const row = object(value);
    if (typeof row.id !== 'string' || !row.id || (row.workspace_id && row.workspace_id !== this.workspace)) return;
    if (type === 'issue_snapshot') {
      const name = title(row.title);
      if (name && !row.restricted) this.issues.set(row.id, name);
      else this.issues.delete(row.id);
    } else if (type === 'task_snapshot') {
      // Only run_only Autopilot tasks snapshot their title here. In particular,
      // a comment-triggered task's summary can contain private message content.
      const autopilot = row.kind === 'autopilot' && row.autopilot_run_id && !row.issue_id;
      this.tasks.set(row.id, row.restricted ? {} : {
        name: title(row.issue_title) ?? (autopilot ? title(row.trigger_summary) : undefined),
        issue: typeof row.issue_id === 'string' ? row.issue_id : undefined,
      });
    }
  }

  cached(id: string): string | undefined {
    const task = this.tasks.get(id);
    return task?.name ?? (task?.issue ? this.issues.get(task.issue) : undefined);
  }

  async resolve(id: string): Promise<string | undefined> {
    const cached = this.cached(id);
    if (cached) return cached;
    // Remember the attempt, including a miss or failure, until the next poll.
    // Read the title from current observations so a later restriction wins.
    let lookup = this.lookups.get(id);
    if (!lookup) {
      lookup = this.lookup(id).catch(() => undefined);
      this.lookups.set(id, lookup);
    }
    await lookup;
    return this.cached(id);
  }

  private async get(path: string): Promise<unknown> {
    const input = {...this.input, TimeoutMs: Math.min(this.input.TimeoutMs ?? 1000, 1000)};
    const response = await fetchBounded(this.input.ApiBase!.replace(/\/$/, '') + path, input, this.workspace, this.profileToken);
    return JSON.parse(response.text);
  }

  private async lookup(id: string): Promise<void> {
    // A short CLI turn can finish before the next scheduled collection.
    if (!this.tasks.has(id)) {
      this.refresh ??= this.get('/api/agent-task-snapshot').then(rows => {
        if (Array.isArray(rows)) for (const row of rows) this.observe('task_snapshot', row);
      }).finally(() => { this.refresh = undefined; });
      await this.refresh;
    }
    const task = this.tasks.get(id);
    if (task?.name || !task?.issue) return;
    if (!this.issues.has(task.issue) && /^[a-z0-9_-]+$/i.test(task.issue)) {
      const issue = await this.get('/api/issues/' + encodeURIComponent(task.issue));
      if (object(issue).id === task.issue) this.observe('issue_snapshot', issue);
    }
  }
}
