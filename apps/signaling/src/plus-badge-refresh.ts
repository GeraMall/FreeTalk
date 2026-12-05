import { getRegisteredPlusBadges } from './authorization.js';
interface BadgePeers {
  registeredAccountIds(): string[];
  refreshPlusBadges(values: ReadonlyMap<string, boolean>): void;
}
/** One bounded API query per1000 active accounts, never one request per participant/message. */
export async function refreshActivePlusBadges(manager: BadgePeers) {
  const ids = manager.registeredAccountIds();
  for (let start = 0; start < ids.length; start += 1000) {
    const values = await getRegisteredPlusBadges(ids.slice(start, start + 1000));
    if (!values) return;
    manager.refreshPlusBadges(values);
  }
}
