/** 認可の監査の記録(F-003 基準 34)。JWT・sub・パス・検索語は入れない */
import type { OperationVia } from '../history/index.js';
import type { Ledger } from '../ledger/index.js';

/** allowed: 通した / unauthorized: 401 / out-of-scope: 範囲の外を指された */
export type AccessDecision = 'allowed' | 'unauthorized' | 'out-of-scope';

export interface AccessRecord {
  readonly via: OperationVia;
  /** 経路の形(例 'GET /api/documents/{id}/text')。要求の値は含まない */
  readonly route: string;
  readonly decision: AccessDecision;
}

export interface AccessAudit {
  record(entry: AccessRecord): void;
}

const SCHEMA: readonly string[] = [
  `CREATE TABLE access_audit(
    seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, via TEXT NOT NULL, route TEXT NOT NULL,
    policy_version TEXT NOT NULL, decision TEXT NOT NULL)`,
];

export function openAccessAudit(options: { readonly ledger: Ledger; readonly policyVersion: string; readonly clock: () => Date }): AccessAudit {
  const { ledger, policyVersion, clock } = options;
  ledger.migrate('access-audit', SCHEMA);
  return Object.freeze({
    record({ via, route, decision }: AccessRecord): void {
      ledger.run('INSERT INTO access_audit(at, via, route, policy_version, decision) VALUES(?, ?, ?, ?, ?)', clock().toISOString(), via, route, policyVersion, decision);
    },
  });
}
