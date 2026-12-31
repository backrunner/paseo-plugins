import type { SessionSummary } from './contracts';

export function searchWords(query: string) {
  return query.toLowerCase().trim().split(/\s+/).filter(Boolean);
}

// Keep the ordering identical when a message hit arrives after the metadata page.
export const TITLE_RANK = 2;
export const AGENT_RANK = 3;
export const DETAILS_RANK = 4;
export const MESSAGE_RANK = 5;

export function matchRank(session: SessionSummary, words: string[]) {
  const title = session.title.toLowerCase();
  if (words.every((word) => title.includes(word))) {
    const phrase = words.join(' ');
    return title === phrase ? 0 : title.startsWith(phrase) ? 1 : TITLE_RANK;
  }
  const original = session.agentTitle?.toLowerCase();
  if (original && words.every((word) => original.includes(word))) return AGENT_RANK;
  const metadata = [
    title,
    original,
    session.projectName,
    session.workspaceName,
    session.cwd,
    session.provider,
    session.model,
    '#' + session.agentId,
  ]
    .join(' ')
    .toLowerCase();
  return words.every((word) => metadata.includes(word)) ? DETAILS_RANK : MESSAGE_RANK;
}
