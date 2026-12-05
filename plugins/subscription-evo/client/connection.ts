import { useEffect, useRef } from 'react';
import { useHosts, type PluginHostSummary } from '@getpaseo/plugin/client';

const EMPTY_HOSTS: readonly PluginHostSummary[] = [];
const useSafeHosts = typeof useHosts === 'function' ? useHosts : () => EMPTY_HOSTS;

export type HostStatus = PluginHostSummary['status'];

export function useHostStatus(hostId: string): HostStatus | null {
  const hosts = useSafeHosts();
  return hosts.find((item) => item.serverId === hostId)?.status ?? null;
}

export function useOnHostOnline(hostId: string, callback: () => void) {
  const status = useHostStatus(hostId);
  const previous = useRef<{ hostId: string; status: HostStatus | null }>({ hostId, status });
  const saved = useRef(callback);
  saved.current = callback;
  useEffect(() => {
    const prev = previous.current;
    previous.current = { hostId, status };
    if (
      prev.hostId === hostId &&
      status === 'online' &&
      prev.status !== null &&
      prev.status !== 'online'
    ) {
      saved.current();
    }
  }, [hostId, status]);
}
