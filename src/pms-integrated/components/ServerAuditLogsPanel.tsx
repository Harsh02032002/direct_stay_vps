import React, { useMemo } from 'react';
import type { AuditLog } from '../../types';
import type { AuditLogEntry } from '../types';
import { AuditLogsModule } from '../modules/AuditLogsModule';
import { useServerAuditLogs } from '../../utils/useServerAuditLogs';

/**
 * Admin audit log screen backed by GET /api/audit-logs (full history from the audit_logs collection), merged with
 * the logs already in client state so the screen never shows less than before.
 */
export const ServerAuditLogsPanel: React.FC<{ appAuditLogs: AuditLog[]; currentRole: string }> = ({
  appAuditLogs,
  currentRole,
}) => {
  const { logs } = useServerAuditLogs(appAuditLogs);
  const entries: AuditLogEntry[] = useMemo(
    () =>
      logs.map((a) => ({
        id: a.id,
        timestamp: a.dateTime ? new Date(a.dateTime).toLocaleString('en-IN') : '',
        actorName: a.performedBy || a.actorUsername || 'User',
        actorRole: a.actorRole || currentRole,
        module: 'PMS',
        action: a.action,
        details: a.details,
        severity: a.outcome === 'failed' || (a.outcome as string) === 'failure' ? 'warning' : 'info',
      })) as AuditLogEntry[],
    [logs, currentRole]
  );
  return <AuditLogsModule logs={entries} />;
};
