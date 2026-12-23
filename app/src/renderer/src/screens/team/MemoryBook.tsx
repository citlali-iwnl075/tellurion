import { useEffect, useState, type FormEvent } from 'react';
import type { TeamMemory } from '../../../../../../protocol/index';
import type { MessageKey } from '@/i18n/locales/zh-CN';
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
 * S114 团队记忆本（团队抽屉的「记忆本」分页）：
 * 列出 svc:teamMemories 的全部条目（新的在上），可新增、就地改字、确认删除。
 * 长度检查与错误码白话都在 lib/memoryProposals 里，规则与 service/src/memory.rs 一致。
 */
function when(at: number): string {
  const d = new Date(at);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return d.toDateString() === new Date().toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

function memoryLength(draft: string): number {
  return Array.from(cleanMemoryText(draft)).length;
}

function overLimit(draft: string): boolean {
  return memoryLength(draft) > MEMORY_TEXT_MAX;
}

function Counter({ draft }: { draft: string }) {
  const { t } = useI18n();
  const n = memoryLength(draft);
  const over = n > MEMORY_TEXT_MAX;
  return (
    <div className="mem-meta">
      <span className={`mem-count${over ? ' over' : ''}`}>
        {over
          ? t('team.memory.over', { n: n - MEMORY_TEXT_MAX })
          : t('team.memory.counter', { n: MEMORY_TEXT_MAX - n })}
      </span>
    </div>
  );
}

export function MemoryBookTab({ teamId }: { teamId: string | null }) {
  const { t } = useI18n();
  const [items, setItems] = useState<TeamMemory[] | null>(null);
  const [loadError, setLoadError] = useState<MessageKey | null>(null);
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);

  const [adding, setAdding] = useState(false);
  const [addDraft, setAddDraft] = useState('');
  const [addError, setAddError] = useState<MessageKey | null>(null);

  const [editId, setEditId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [editError, setEditError] = useState<MessageKey | null>(null);

  const [delId, setDelId] = useState<string | null>(null);
  const [delError, setDelError] = useState<MessageKey | null>(null);

  useEffect(() => {
    let alive = true;
    setItems(null);
    setLoadError(null);
    setAdding(false);
    setAddDraft('');
    setAddError(null);
    setEditId(null);
    setEditDraft('');
    setEditError(null);
    setDelId(null);
    setDelError(null);
    setBusy(false);
    if (!teamId) {
      setItems([]);
      return;
    }
    const bridge = serviceBridge();
    if (!bridge?.teamMemories) {
      setItems([]);
      return;
    }
    void bridge.teamMemories(teamId).then((res) => {
      if (!alive) return;
      if (res.ok) setItems(res.data.items);
      else {
        setItems([]);
        setLoadError(memoryErrorKey(res.code));
      }
    });
    return () => {
      alive = false;
    };
  }, [teamId, reload]);

  const submitAdd = async (e: FormEvent) => {
    e.preventDefault();
    if (!teamId || busy) return;
    const problem = memoryTextProblem(addDraft);
    if (problem) {
      setAddError(memoryProblemKey(problem));
      return;
    }
    const bridge = serviceBridge();
    if (!bridge?.addTeamMemory) {
      setAddError('team.memory.saveFailed');
      return;
    }
    setBusy(true);
    setAddError(null);
    const res = await bridge.addTeamMemory(teamId, {
      requestId: newRequestId(),
      text: cleanMemoryText(addDraft),
      sourceMessageId: null,
    });
    setBusy(false);
    if (!res.ok) {
      setAddError(memoryErrorKey(res.code));
      return;
    }
    const row = res.data;
    setItems((prev) => [row, ...(prev ?? []).filter((m) => m.id !== row.id)]);
    setAdding(false);
    setAddDraft('');
  };

  const submitEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!teamId || !editId || busy) return;
    const target = items?.find((m) => m.id === editId);
    if (!target) {
      setEditId(null);
      return;
    }
    const problem = memoryTextProblem(editDraft);
    if (problem) {
      setEditError(memoryProblemKey(problem));
      return;
    }
    const bridge = serviceBridge();
    if (!bridge?.patchTeamMemory) {
      setEditError('team.memory.saveFailed');
      return;
    }
    setBusy(true);
    setEditError(null);
    const res = await bridge.patchTeamMemory(teamId, editId, {
      requestId: newRequestId(),
      text: cleanMemoryText(editDraft),
      expectedRevision: target.revision,
    });
    setBusy(false);
    if (!res.ok) {
      setEditError(memoryErrorKey(res.code));
      return;
    }
    const row = res.data;
    setItems((prev) => (prev ?? []).map((m) => (m.id === row.id ? row : m)));
    setEditId(null);
    setEditDraft('');
  };

  const submitDelete = async (e: FormEvent) => {
    e.preventDefault();
    if (!teamId || !delId || busy) return;
    const target = items?.find((m) => m.id === delId);
    if (!target) {
      setDelId(null);
      return;
    }
    const bridge = serviceBridge();
    if (!bridge?.deleteTeamMemory) {
      setDelError('team.memory.saveFailed');
      return;
    }
    setBusy(true);
    setDelError(null);
    const res = await bridge.deleteTeamMemory(teamId, delId, newRequestId(), target.revision);
    setBusy(false);
    if (!res.ok) {
      setDelError(memoryErrorKey(res.code));
      return;
    }
    const gone = delId;
    setItems((prev) => (prev ?? []).filter((m) => m.id !== gone));
    setDelId(null);
  };

  const cancelEdit = () => {
    const hadConflict = editError === 'team.memory.conflict';
    setEditId(null);
    setEditDraft('');
    setEditError(null);
    if (hadConflict) setReload((n) => n + 1);
  };

  const addOver = overLimit(addDraft);
  const editOver = overLimit(editDraft);

  return (
    <div className="mem-book">
      <div className="mem-head">
        <span className="mem-title">{t('team.memory.title')}</span>
        <button
          className="btn sm"
          type="button"
          disabled={!teamId || adding || busy}
          onClick={() => {
            setAdding(true);
            setAddDraft('');
            setAddError(null);
            setEditId(null);
            setDelId(null);
          }}
        >
          {t('team.memory.add')}
        </button>
      </div>
      <p className="mem-hint">{t('team.memory.hint')}</p>

      {adding ? (
        <form className="mem-form" onSubmit={(e) => void submitAdd(e)}>
          <textarea
            className="mem-input"
            aria-label={t('team.memory.addLabel')}
            placeholder={t('team.memory.addLabel')}
            value={addDraft}
            rows={3}
            onChange={(e) => {
              setAddDraft(e.target.value);
              setAddError(null);
            }}
          />
          <Counter draft={addDraft} />
          {addOver || addError ? (
            <div className="composer-error" role="alert">
              {addOver ? t('team.memory.tooLong') : t(addError!)}
            </div>
          ) : null}
          <div className="mem-form-actions">
            <button className="btn sm" type="submit" disabled={busy || addOver}>
              {t('team.memory.save')}
            </button>
            <button
              className="btn ghost sm"
              type="button"
              disabled={busy}
              onClick={() => {
                setAdding(false);
                setAddDraft('');
                setAddError(null);
              }}
            >
              {t('common.cancel')}
            </button>
          </div>
        </form>
      ) : null}

      {!teamId ? (
        <div className="usage-empty">{t('team.memory.teamOnly')}</div>
      ) : items === null ? (
        <div className="usage-empty">{t('team.memory.loading')}</div>
      ) : loadError ? (
        <div className="usage-empty">{t(loadError)}</div>
      ) : items.length === 0 ? (
        <div className="usage-empty">{t('team.memory.empty')}</div>
      ) : (
        <ul className="mem-list">
          {items.map((m) => (
            <li key={m.id} className="mem-item" data-memory-id={m.id}>
              {editId === m.id ? (
                <form className="mem-form" onSubmit={(e) => void submitEdit(e)}>
                  <textarea
                    className="mem-input"
                    aria-label={t('team.memory.editLabel')}
                    value={editDraft}
                    rows={3}
                    onChange={(e) => {
                      setEditDraft(e.target.value);
                      setEditError(null);
                    }}
                  />
                  <Counter draft={editDraft} />
                  {editOver || editError ? (
                    <div className="composer-error" role="alert">
                      {editOver ? t('team.memory.tooLong') : t(editError!)}
                    </div>
                  ) : null}
                  <div className="mem-form-actions">
                    <button className="btn sm" type="submit" disabled={busy || editOver}>
                      {t('team.memory.save')}
                    </button>
                    <button className="btn ghost sm" type="button" disabled={busy} onClick={cancelEdit}>
                      {t('common.cancel')}
                    </button>
                  </div>
                </form>
              ) : (
                <>
                  <div className="mem-text">{m.text}</div>
                  <div className="mem-meta">
                    <span className="mem-time">{when(m.updatedAt || m.createdAt)}</span>
                    <span className="mem-actions">
                      <button
                        className="link-btn"
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          setEditId(m.id);
                          setEditDraft(m.text);
                          setEditError(null);
                          setAdding(false);
                          setDelId(null);
                        }}
                      >
                        {t('team.memory.edit')}
                      </button>
                      <button
                        className="link-btn danger"
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          setDelId(m.id);
                          setDelError(null);
                          setAdding(false);
                          setEditId(null);
                        }}
                      >
                        {t('team.memory.delete')}
                      </button>
                    </span>
                  </div>
                  {delId === m.id ? (
                    <form className="mem-confirm" onSubmit={(e) => void submitDelete(e)}>
                      <div className="mem-confirm-text">{t('team.memory.deleteConfirm')}</div>
                      {delError ? (
                        <div className="composer-error" role="alert">
                          {t(delError)}
                        </div>
                      ) : null}
                      <div className="mem-form-actions">
                        <button className="btn sm danger" type="submit" disabled={busy}>
                          {t('team.memory.delete')}
                        </button>
                        <button
                          className="btn ghost sm"
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            setDelId(null);
                            setDelError(null);
                          }}
                        >
                          {t('common.cancel')}
                        </button>
                      </div>
                    </form>
                  ) : null}
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
