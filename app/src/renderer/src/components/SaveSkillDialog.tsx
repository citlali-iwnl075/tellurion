import { useEffect, useRef, useState } from 'react';
import {
  LOCAL_SKILL_DESCRIPTION_MAX,
  LOCAL_SKILL_NAME_MAX,
  validateLocalSkillInput,
  type LocalSkillSummary,
} from '../../../shared/skills/localSkill';
import { useFallbackText } from '@/lib/fallbackText';
import { skillsBridge } from '@/lib/skills';

/**
 * S194 (#122): "存成技能" form. Name / description / content (prefilled with the message text,
 * editable) → a local custom skill saved by the main process under `<userData>/skills/`.
 * Locale keys `skills.save.*` are owned by the locale owner; built-in zh-CN fallbacks are used until
 * they land.
 */
export function SaveSkillDialog({
  text,
  initial,
  onClose,
}: {
  text: string;
  /** S214 B3: optional prefilled draft (from a reviewed desktop trace); the user can edit everything before saving. */
  initial?: { name?: string; description?: string; content?: string };
  onClose: () => void;
}) {
  const tx = useFallbackText();
  const [name, setName] = useState(initial?.name ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [content, setContent] = useState(initial?.content ?? text);
  const [busy, setBusy] = useState(false);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [errorFallback, setErrorFallback] = useState('');
  const [saved, setSaved] = useState<LocalSkillSummary | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    nameRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const fail = (key: string, fallback: string): void => {
    setErrorKey(key);
    setErrorFallback(fallback);
  };

  const failWithCode = (code: string): void => {
    switch (code) {
      case 'INVALID_NAME':
        fail('skills.save.invalidName', '名称只能用 2–40 个小写英文、数字或连字符，不能以连字符开头或结尾');
        break;
      case 'INVALID_DESCRIPTION':
        fail('skills.save.invalidDesc', `请填写说明（最多 ${LOCAL_SKILL_DESCRIPTION_MAX} 字，不能换行）`);
        break;
      case 'INVALID_CONTENT':
        fail('skills.save.emptyContent', '内容不能是空的');
        break;
      case 'TOO_LARGE':
        fail('skills.save.tooLarge', '内容太大了，最多约 128 KB');
        break;
      case 'CONFLICT':
        fail('skills.save.conflict', '已经有同名的技能了（包括官方技能），换个名称');
        break;
      default:
        fail('skills.save.failed', '没保存成功，请再试一次');
    }
  };

  const submit = async (): Promise<void> => {
    if (busy) return;
    setErrorKey(null);
    const checked = validateLocalSkillInput({ name, description, content });
    if (!checked.ok) {
      failWithCode(checked.code);
      return;
    }
    const bridge = skillsBridge();
    if (!bridge) {
      fail('skills.save.failed', '没保存成功，请再试一次');
      return;
    }
    setBusy(true);
    try {
      const res = await bridge.createLocal(checked.draft);
      if (res.ok) setSaved(res.data);
      else failWithCode(res.code);
    } catch {
      fail('skills.save.failed', '没保存成功，请再试一次');
    } finally {
      setBusy(false);
    }
  };

  const title = tx('skills.save.action', '存成技能');

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}
    >
      <div className="modal save-skill-dialog" role="dialog" aria-modal="true" aria-labelledby="save-skill-title">
        <h2 className="modal-title" id="save-skill-title">
          {title}
        </h2>
        {saved ? (
          <>
            <div className="save-skill-done" role="status">
              {tx(
                'skills.save.saved',
                '已存成技能「{{name}}」。可以在设定 → 技能里看到或删除；之后工具投送会跟着送给伙伴。',
                { name: saved.name }
              )}
            </div>
            <div className="modal-actions">
              <button type="button" className="btn sm" onClick={onClose}>
                {tx('common.close', '关闭')}
              </button>
            </div>
          </>
        ) : (
          <>
            <label className="modal-label" htmlFor="save-skill-name">
              {tx('skills.save.name', '名称')}
            </label>
            <input
              id="save-skill-name"
              ref={nameRef}
              className="modal-input"
              value={name}
              maxLength={LOCAL_SKILL_NAME_MAX}
              placeholder="weekly-report"
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setName(e.target.value)}
            />
            <div className="modal-hint">
              {tx('skills.save.nameHint', '小写英文、数字或连字符（2–40 个），例如 weekly-report')}
            </div>

            <label className="modal-label" htmlFor="save-skill-desc">
              {tx('skills.save.description', '说明')}
            </label>
            <input
              id="save-skill-desc"
              className="modal-input"
              value={description}
              maxLength={LOCAL_SKILL_DESCRIPTION_MAX}
              onChange={(e) => setDescription(e.target.value)}
            />
            <div className="modal-hint">
              {tx('skills.save.descHint', '一句话说明这个技能做什么、什么时候用（伙伴会看到）')}
            </div>

            <label className="modal-label" htmlFor="save-skill-content">
              {tx('skills.save.content', '内容')}
            </label>
            <textarea
              id="save-skill-content"
              className="modal-input save-skill-content"
              value={content}
              rows={10}
              spellCheck={false}
              onChange={(e) => setContent(e.target.value)}
            />
            <div className="modal-hint">
              {tx('skills.save.contentHint', '默认填了这则讯息的内容，可以修改后再保存')}
            </div>

            <div className="modal-actions">
              {errorKey ? (
                <span className="save-skill-err" role="alert">
                  {tx(errorKey, errorFallback)}
                </span>
              ) : null}
              <button type="button" className="btn sm" onClick={onClose} disabled={busy}>
                {tx('common.cancel', '取消')}
              </button>
              <button type="button" className="btn sm primary" onClick={() => void submit()} disabled={busy}>
                {busy ? tx('skills.save.saving', '保存中…') : tx('skills.save.submit', '保存')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
