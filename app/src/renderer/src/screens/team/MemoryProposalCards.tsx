import { useState } from 'react';
import { useI18n } from '@/i18n';
import { serviceBridge } from '@/lib/service';
import { newRequestId } from '@/lib/summary';
import {
  cleanMemoryText,
  memoryErrorKey,
  memoryProblemKey,
  memoryTextProblem,
  MEMORY_TEXT_MAX,
} from '@/lib/memoryProposals';

/**
 * S114 「记忆提议」卡片：伙伴回复里的【记忆提议】块从正文拿掉后，在这里问「记不记下来」。
 * 记下来 → 带这条回复的 id 走 svc:addTeamMemory（先在卡片里展开改字，改短到 200 字以内再送）。
 * 不用了 → 卡片收起。
 * 「已记下／不用了」只存在这台电脑的 localStorage（不落库），换一台电脑会再问一次。
 */
type ProposalMark = 'saved' | 'ignored';

const STORE_KEY = 'tellurion.memoryProposals';

function markKey(messageId: string, index: number): string {
  return `${messageId}#${index}`;
}

function loadMarks(): Record<string, ProposalMark> {
  try {
    const raw = globalThis.localStorage?.getItem(STORE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, ProposalMark> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v === 'saved' || v === 'ignored') out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writeMark(messageId: string, index: number, mark: ProposalMark): void {
  try {
    const all = loadMarks();
    all[markKey(messageId, index)] = mark;
    globalThis.localStorage?.setItem(STORE_KEY, JSON.stringify(all));
  } catch {
    // storage unavailable: the mark just won't survive a reload
  }
}

export function MemoryProposalCards({
  messageId,
  proposals,
  teamId,
}: {
  messageId: string;
  proposals: string[];
  teamId: string;
}) {
  const { t } = useI18n();
  const [marks, setMarks] = useState<Record<string, ProposalMark>>(loadMarks);
  const [editing, setEditing] = useState<number | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (proposals.length === 0) return null;

  const count = Array.from(cleanMemoryText(draft)).length;
  const over = count > MEMORY_TEXT_MAX;

  const begin = (index: number) => {
    setError(null);
    setEditing(index);
    setDraft(proposals[index] ?? '');
  };

  const cancelEdit = () => {
    setEditing(null);
    setError(null);
  };

  const dismiss = (index: number) => {
    writeMark(messageId, index, 'ignored');
    setMarks(loadMarks());
    if (editing === index) cancelEdit();
  };

  const submit = async () => {
    if (editing === null || busy) return;
    const problem = memoryTextProblem(draft);
    if (problem) {
      setError(t(memoryProblemKey(problem)));
      return;
    }
    const bridge = serviceBridge();
    if (!bridge?.addTeamMemory) {
      setError(t('team.memory.saveFailed'));
      return;
    }
    setBusy(true);
    setError(null);
    const res = await bridge.addTeamMemory(teamId, {
      requestId: newRequestId(),
      text: cleanMemoryText(draft),
      sourceMessageId: messageId,
    });
    setBusy(false);
    if (!res.ok) {
      setError(t(memoryErrorKey(res.code)));
      return;
    }
    writeMark(messageId, editing, 'saved');
    setMarks(loadMarks());
    setEditing(null);
  };

  const visible = proposals
    .map((proposal, index) => ({ proposal, index }))
    .filter(({ index }) => marks[markKey(messageId, index)] !== 'ignored');
  if (visible.length === 0) return null;

  return (
    <div className="mem-proposals">
      {visible.map(({ proposal, index }) => {
        const saved = marks[markKey(messageId, index)] === 'saved';
        if (saved) {
          return (
            <div key={index} className="mem-proposal mem-proposal-saved" data-proposal={index}>
              <span className="mem-proposal-saved-text">{t('team.memoryProposal.saved')}</span>
            </div>
          );
        }
        const open = editing === index;
        return (
          <div key={index} className="mem-proposal" data-proposal={index}>
            <div className="mem-proposal-head">
              <span className="mem-proposal-label">{t('team.memoryProposal.label')}</span>
              <span className="mem-proposal-prompt">{t('team.memoryProposal.prompt')}</span>
            </div>
            {open ? (
              <>
                <textarea
                  className="mem-input mem-proposal-input"
                  aria-label={t('team.memoryProposal.editLabel')}
                  value={draft}
                  rows={2}
                  onChange={(e) => {
                    setDraft(e.target.value);
                    setError(null);
                  }}
                />
                <div className="mem-proposal-meta">
                  <span className={`mem-count${over ? ' over' : ''}`}>
                    {over
                      ? t('team.memory.over', { n: count - MEMORY_TEXT_MAX })
                      : t('team.memory.counter', { n: MEMORY_TEXT_MAX - count })}
                  </span>
                </div>
                {over || error ? (
                  <div className="composer-error" role="alert">
                    {over ? t('team.memory.tooLong') : error}
                  </div>
                ) : null}
                <div className="mem-proposal-actions">
                  <button
                    className="btn sm"
                    type="button"
                    disabled={busy || over}
                    onClick={() => void submit()}
                  >
                    {t('team.memory.save')}
                  </button>
                  <button className="btn ghost sm" type="button" disabled={busy} onClick={cancelEdit}>
                    {t('common.cancel')}
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="mem-proposal-text">{proposal}</div>
                <div className="mem-proposal-actions">
                  <button className="btn sm" type="button" onClick={() => begin(index)}>
                    {t('team.memoryProposal.remember')}
                  </button>
                  <button className="btn ghost sm" type="button" onClick={() => dismiss(index)}>
                    {t('team.memoryProposal.dismiss')}
                  </button>
                </div>
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}
