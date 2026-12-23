// S267 (#66): Token page project grouping rules.
import { describe, expect, it } from 'vitest';
import { createProjectClassifier, folderTitle, normalizeFolder, projectGroups, type ProjectChannel } from '@/lib/usageProjects';
import type { UsageRecord } from '@/lib/usage';

const rec = (partial: Partial<UsageRecord> & Pick<UsageRecord, 'partnerId' | 'input'>): UsageRecord => ({
  day: '2026-12-20',
  projectId: null,
  output: 0,
  cacheRead: 0,
  valueUsd: 0,
  ...partial,
});

const chan = (partial: Partial<ProjectChannel> & Pick<ProjectChannel, 'id' | 'teamId' | 'kind' | 'name'>): ProjectChannel => ({
  workspaceDir: null,
  ...partial,
});
const team = (id: string, name: string, workspaceDir: string | null = null): ProjectChannel =>
  chan({ id, teamId: id, kind: 'team', name, workspaceDir });
const direct = (id: string, teamId: string, name: string, workspaceDir: string | null = null): ProjectChannel =>
  chan({ id, teamId, kind: 'direct', name, workspaceDir });

describe('normalizeFolder / folderTitle', () => {
  it('normalizes slashes, trailing separators and case', () => {
    expect(normalizeFolder(' D:/Work/Site/ ')).toBe('d:\\work\\site');
    expect(normalizeFolder('D:\\Work\\Site\\\\')).toBe('d:\\work\\site');
    expect(normalizeFolder('')).toBe('');
  });

  it('titles a folder with its last segment (root keeps the drive)', () => {
    expect(folderTitle('D:\\work\\Site')).toBe('Site');
    expect(folderTitle('D:/work/Site/')).toBe('Site');
    expect(folderTitle('C:\\')).toBe('C:');
  });
});

describe('createProjectClassifier', () => {
  const channels = [
    team('tell', 'Tellurion', 'D:\\work\\Site'),
    direct('d-tell-codex', 'tell', 'Tellurion · 龙娘'),
    team('phys', '示例团队'),
    direct('d-phys-claude', 'phys', '示例团队 · 小克'),
  ];
  const classify = createProjectClassifier(channels);

  it('team with a working folder groups by the folder', () => {
    const info = classify(
      rec({ partnerId: 'claude', input: 100, teamId: 'tell', channelId: 'tell', channelKind: 'team', projectId: 'tell' }),
    );
    expect(info.kind).toBe('folder');
    expect(info.key).toBe('folder:d:\\work\\site');
    expect(info.title).toBe('Site');
    expect(info.folder).toBe('D:\\work\\Site');
  });

  it('direct chat inherits the team folder when its channel has none', () => {
    const info = classify(
      rec({ partnerId: 'codex', input: 100, teamId: 'tell', channelId: 'd-tell-codex', channelKind: 'direct', projectId: 'd-tell-codex' }),
    );
    expect(info.kind).toBe('folder');
    expect(info.key).toBe('folder:d:\\work\\site');
  });

  it('team without a working folder groups by the team name', () => {
    const info = classify(
      rec({ partnerId: 'claude', input: 100, teamId: 'phys', channelId: 'phys', channelKind: 'team', projectId: 'phys' }),
    );
    expect(info.kind).toBe('team');
    expect(info.title).toBe('示例团队');
    expect(info.key).toBe('team:phys');
  });

  it('direct chat without a working folder goes to unassigned', () => {
    const info = classify(
      rec({ partnerId: 'claude', input: 100, teamId: 'phys', channelId: 'd-phys-claude', channelKind: 'direct', projectId: 'd-phys-claude' }),
    );
    expect(info.kind).toBe('unassigned');
    expect(info.key).toBe('unassigned');
    expect(info.title).toBeNull();
  });

  it('a direct record whose channel is no longer listed still goes to unassigned (not a team name)', () => {
    const info = classify(
      rec({ partnerId: 'codex', input: 100, teamId: 'phys', channelId: 'd-gone', channelKind: 'direct', projectId: 'd-gone' }),
    );
    expect(info.kind).toBe('unassigned');
  });

  it('old rows without channelId still resolve by projectId / teamId', () => {
    const byProject = classify(rec({ partnerId: 'claude', input: 100, projectId: 'tell' }));
    expect(byProject.kind).toBe('folder');
    const byTeam = classify(rec({ partnerId: 'claude', input: 100, teamId: 'phys', projectId: 'phys' }));
    expect(byTeam.kind).toBe('team');
    expect(byTeam.title).toBe('示例团队');
  });

  it('preview samples (no channels) keep legacy project ids; nothing at all is unassigned', () => {
    const legacy = createProjectClassifier([])(rec({ partnerId: 'claude', input: 100, projectId: 'project-1' }));
    expect(legacy.kind).toBe('legacy');
    expect(legacy.legacyId).toBe('project-1');
    const none = createProjectClassifier([])(rec({ partnerId: 'claude', input: 100 }));
    expect(none.kind).toBe('unassigned');
  });
});

describe('projectGroups', () => {
  const channels = [
    team('tell', 'Tellurion', 'D:\\work\\Site'),
    direct('d-tell-codex', 'tell', 'Tellurion · 龙娘'),
    direct('d-tell-claude', 'tell', 'Tellurion · 小克'),
    team('phys', '示例团队'),
    direct('d-phys-claude', 'phys', '示例团队 · 小克'),
    team('mirror', '镜像团队', 'd:/WORK/site/'),
  ];

  it('merges team + direct chats sharing one working folder into one project', () => {
    const groups = projectGroups(
      [
        rec({ partnerId: 'claude', input: 300, valueUsd: 3, teamId: 'tell', channelId: 'tell', channelKind: 'team', projectId: 'tell' }),
        rec({ partnerId: 'codex', input: 200, valueUsd: 2, teamId: 'tell', channelId: 'd-tell-codex', channelKind: 'direct', projectId: 'd-tell-codex' }),
        rec({ partnerId: 'codex', input: 100, valueUsd: 1, teamId: 'tell', channelId: 'd-tell-claude', channelKind: 'direct', projectId: 'd-tell-claude' }),
      ],
      channels,
    );
    expect(groups).toHaveLength(1);
    expect(groups[0].kind).toBe('folder');
    expect(groups[0].title).toBe('Site');
    expect(groups[0].tokens).toBe(600);
    expect(groups[0].valueUsd).toBe(6);
    expect(groups[0].partnerIds).toEqual(['claude', 'codex']);
  });

  it('merges two teams pointing at the same folder (case / slash differences)', () => {
    const groups = projectGroups(
      [
        rec({ partnerId: 'claude', input: 300, teamId: 'tell', channelId: 'tell', channelKind: 'team', projectId: 'tell' }),
        rec({ partnerId: 'codex', input: 200, teamId: 'mirror', channelId: 'mirror', channelKind: 'team', projectId: 'mirror' }),
      ],
      channels,
    );
    expect(groups).toHaveLength(1);
    expect(groups[0].title).toBe('Site');
    expect(groups[0].tokens).toBe(500);
  });

  it('keeps a folderless team under its team name and lumps folderless direct chats into unassigned', () => {
    const groups = projectGroups(
      [
        rec({ partnerId: 'claude', input: 50, teamId: 'phys', channelId: 'phys', channelKind: 'team', projectId: 'phys' }),
        rec({ partnerId: 'codex', input: 40, teamId: 'phys', channelId: 'd-phys-claude', channelKind: 'direct', projectId: 'd-phys-claude' }),
        rec({ partnerId: 'codex', input: 30 }), // local CLI record with no project at all
      ],
      channels,
    );
    expect(groups.map((g) => [g.kind, g.title, g.tokens])).toEqual([
      ['team', '示例团队', 50],
      ['unassigned', null, 70],
    ]);
  });

  it('sorts by tokens but always leaves unassigned last', () => {
    const groups = projectGroups(
      [
        rec({ partnerId: 'claude', input: 900, teamId: 'phys', channelId: 'd-phys-claude', channelKind: 'direct', projectId: 'd-phys-claude' }),
        rec({ partnerId: 'codex', input: 100, teamId: 'tell', channelId: 'tell', channelKind: 'team', projectId: 'tell' }),
        rec({ partnerId: 'claude', input: 300, teamId: 'phys', channelId: 'phys', channelKind: 'team', projectId: 'phys' }),
      ],
      channels,
    );
    expect(groups.map((g) => [g.kind, g.kind === 'folder' ? g.title : g.title ?? '未分项目', g.tokens])).toEqual([
      ['team', '示例团队', 300],
      ['folder', 'Site', 100],
      ['unassigned', '未分项目', 900],
    ]);
  });

  it('falls back to legacy project ids for preview samples and never merges them with folders', () => {
    const groups = projectGroups(
      [
        rec({ partnerId: 'claude', input: 100, projectId: 'project-a' }),
        rec({ partnerId: 'codex', input: 50, projectId: 'project-b' }),
        rec({ partnerId: 'claude', input: 25 }),
      ],
      [],
    );
    expect(groups.map((g) => [g.kind, g.legacyId, g.tokens])).toEqual([
      ['legacy', 'project-a', 100],
      ['legacy', 'project-b', 50],
      ['unassigned', null, 25],
    ]);
  });
});

describe('named local logs (S500)', () => {
  it('groups by project name, ranks them above unassigned, and lets a channel win', () => {
    const groups = projectGroups([
      rec({ partnerId: 'claude', input: 5, projectName: 'Old team' }),
      rec({ partnerId: 'codex', input: 7, projectName: 'Old team' }),
      rec({ partnerId: 'claude', input: 100 }),
      rec({ partnerId: 'claude', input: 3, projectId: 't1', projectName: 'Old team' }),
    ], [team('t1', 'Site', 'D:\\work\\Site')]);
    expect(groups.map((g) => [g.kind, g.title, g.tokens])).toEqual([['named', 'Old team', 12], ['folder', 'Site', 3], ['unassigned', null, 100]]);
  });
});
