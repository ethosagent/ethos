import { describe, expect, it } from 'vitest';
import { matchSet, searchNodes } from '../search';
import { GRAPH, hubGraph } from './graph-fixture';

describe('searchNodes (NV-3)', () => {
  it('ranks a title prefix above a subtitle match above a summary match', () => {
    const ethos = searchNodes(GRAPH, 'ethos').map((n) => n.id);
    expect(ethos[0]).toBe('app-ethos'); // title prefix
    expect(ethos.slice(1).sort()).toEqual(['ext-anthropic', 'pkg-core']); // subtitle only

    const tools = searchNodes(GRAPH, 'tools').map((n) => n.id);
    expect(tools.slice(0, 2).sort()).toEqual(['fam-tools', 'toolset']); // title prefix
    expect(tools[tools.length - 1]).toBe('agent-loop'); // summary only
  });

  it('puts a title substring above a summary-only match', () => {
    // "loop": the title of agent-loop contains it; nothing else does.
    expect(searchNodes(GRAPH, 'loop').map((n) => n.id)).toEqual(['agent-loop']);
  });

  it('is case-insensitive and matches the subtitle', () => {
    expect(searchNodes(GRAPH, 'CLAUDE-OPUS').map((n) => n.id)).toEqual(['researcher']);
    expect(searchNodes(GRAPH, '@ethosagent/core').map((n) => n.id)).toEqual(['pkg-core']);
  });

  it('returns at most 8 results', () => {
    expect(searchNodes(hubGraph(30), 'spoke')).toHaveLength(8);
  });

  it('is empty for no match and for a blank query (ST-2)', () => {
    expect(searchNodes(GRAPH, 'zzzz')).toEqual([]);
    expect(searchNodes(GRAPH, '   ')).toEqual([]);
  });

  it('is stable: equal scores order by weight, then id', () => {
    const ids = searchNodes(hubGraph(3), 'spoke').map((n) => n.id);
    expect(ids).toEqual(['spoke-00', 'spoke-01', 'spoke-02']);
  });
});

describe('matchSet', () => {
  it('holds every match, not just the first 8', () => {
    expect(matchSet(hubGraph(30), 'spoke').size).toBe(30);
  });

  it('is empty for a blank query', () => {
    expect(matchSet(GRAPH, '').size).toBe(0);
  });
});
