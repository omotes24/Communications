/**
 * 試験用の、メモリ上の Supabase。保存の処理（cloud-store）が使う問い合わせだけを再現する。
 * 行の更新で updated_at が進むこと（データベースのトリガー）と、セッションを消すと本文も
 * 消えること（外部キーの cascade）も再現する。
 */

type Row = Record<string, unknown>;
type Filter = (row: Row) => boolean;
type Result = { data: unknown; error: null };

const primaryKeys: Record<string, string> = {
  profiles: "user_id",
  user_settings: "user_id",
};

export type FakeSupabaseCall = {
  table: string;
  operation: "select" | "upsert" | "insert" | "delete";
  /** 書いた行、または消した行の数。 */
  rows: number;
};

export class FakeSupabase {
  readonly tables = new Map<string, Row[]>();
  readonly calls: FakeSupabaseCall[] = [];
  private clock = Date.parse("2026-12-16T00:00:00.000Z");

  rows(table: string): Row[] {
    let rows = this.tables.get(table);
    if (!rows) {
      rows = [];
      this.tables.set(table, rows);
    }
    return rows;
  }

  /** 書き込みの記録だけを取り出す。 */
  writes(): FakeSupabaseCall[] {
    return this.calls.filter((call) => call.operation !== "select");
  }

  clearCalls(): void {
    this.calls.length = 0;
  }

  private now(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString().replace("Z", "000+00:00");
  }

  from(table: string) {
    return new FakeQuery(this, table);
  }

  /** @internal */
  write(table: string, incoming: Row[], mode: "upsert" | "insert"): void {
    const rows = this.rows(table);
    const key = primaryKeys[table] ?? "id";
    for (const next of incoming) {
      const index =
        mode === "upsert" && next[key] !== undefined
          ? rows.findIndex((row) => row[key] === next[key])
          : -1;
      if (index >= 0) {
        // 更新のときは、トリガーが updated_at を現在の時刻にする。
        rows[index] = { ...rows[index], ...next, updated_at: this.now() };
      } else {
        const now = this.now();
        rows.push({
          id: `row-${rows.length + 1}-${now}`,
          created_at: now,
          updated_at: now,
          ...next,
        });
      }
    }
    this.calls.push({ table, operation: mode, rows: incoming.length });
  }

  /** @internal */
  remove(table: string, filters: Filter[]): void {
    const rows = this.rows(table);
    const kept = rows.filter((row) => !filters.every((filter) => filter(row)));
    const removed = rows.filter((row) => !kept.includes(row));
    this.tables.set(table, kept);
    if (table === "interview_sessions") {
      const ids = new Set(removed.map((row) => row.id));
      this.tables.set(
        "interview_messages",
        this.rows("interview_messages").filter(
          (row) => !ids.has(row.session_id),
        ),
      );
    }
    this.calls.push({ table, operation: "delete", rows: removed.length });
  }
}

class FakeQuery implements PromiseLike<Result> {
  private operation: "select" | "delete" = "select";
  private readonly filters: Filter[] = [];
  private sort: { column: string; ascending: boolean } | null = null;
  private max: number | null = null;

  constructor(
    private readonly db: FakeSupabase,
    private readonly table: string,
  ) {}

  select(): this {
    return this;
  }

  delete(): this {
    this.operation = "delete";
    return this;
  }

  eq(column: string, value: unknown): this {
    this.filters.push((row) => row[column] === value);
    return this;
  }

  in(column: string, values: unknown[]): this {
    this.filters.push((row) => values.includes(row[column]));
    return this;
  }

  /** `a.eq.1,b.eq.2` の形だけを読む。 */
  or(expression: string): this {
    const conditions = expression.split(",").map((part) => {
      const [column, , ...rest] = part.split(".");
      return { column, value: rest.join(".") };
    });
    this.filters.push((row) =>
      conditions.some((item) => String(row[item.column]) === item.value),
    );
    return this;
  }

  order(column: string, options: { ascending?: boolean } = {}): this {
    this.sort = { column, ascending: options.ascending ?? true };
    return this;
  }

  limit(count: number): this {
    this.max = count;
    return this;
  }

  maybeSingle(): Promise<Result> {
    return Promise.resolve(this.run()).then((result) => ({
      data: (result.data as Row[])[0] ?? null,
      error: null,
    }));
  }

  upsert(
    rows: Row | Row[],
  ): PromiseLike<Result> & { select: () => Promise<Result> } {
    return this.writeRows(rows, "upsert");
  }

  insert(
    rows: Row | Row[],
  ): PromiseLike<Result> & { select: () => Promise<Result> } {
    return this.writeRows(rows, "insert");
  }

  private writeRows(rows: Row | Row[], mode: "upsert" | "insert") {
    const incoming = Array.isArray(rows) ? rows : [rows];
    this.db.write(this.table, incoming, mode);
    const result: Result = { data: null, error: null };
    const promise = Promise.resolve(result);
    return {
      then: promise.then.bind(promise),
      select: () => Promise.resolve({ data: incoming, error: null }),
    } as PromiseLike<Result> & { select: () => Promise<Result> };
  }

  private run(): Result {
    if (this.operation === "delete") {
      this.db.remove(this.table, this.filters);
      return { data: null, error: null };
    }
    let rows = this.db
      .rows(this.table)
      .filter((row) => this.filters.every((filter) => filter(row)));
    if (this.sort) {
      const { column, ascending } = this.sort;
      rows = [...rows].sort((left, right) => {
        const order = String(left[column]).localeCompare(String(right[column]));
        return ascending ? order : -order;
      });
    }
    if (this.max !== null) {
      rows = rows.slice(0, this.max);
    }
    this.db.calls.push({
      table: this.table,
      operation: "select",
      rows: rows.length,
    });
    return { data: rows.map((row) => ({ ...row })), error: null };
  }

  then<TResult1 = Result, TResult2 = never>(
    onfulfilled?: ((value: Result) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    return new Promise<Result>((resolve) => resolve(this.run())).then(
      onfulfilled,
      onrejected,
    );
  }
}
