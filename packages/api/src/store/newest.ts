/** The most records of requests, costs and risk levels kept in memory, in each list. The files on disk keep them all. */
export const NEWEST_RECORDS = 20_000;

/** Add `item`; the oldest go when there are more than `most`. */
export function pushNewest<T>(list: T[], item: T, most = NEWEST_RECORDS): void {
  list.push(item);
  if (list.length > most * 1.05) list.splice(0, list.length - most);
}
