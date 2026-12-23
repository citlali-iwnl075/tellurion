// S192 (#124): per-partner switches for the deliveries of `toolDelivery.prepareRun`
// (skills, knowledge MCP, team status MCP; S195 #56 added the fourth one, image generation
// MCP; S206 #123 added the fifth one, cross-team messaging; S224 #137 added the sixth one,
// partner dispatch / 互相派工). Default: skills/knowledge/teamStatus/imageGen/teamDispatch are
// on; crossTeam and appTools are off (opt-in).
// claude / codex get all six; S219 API partners (deepseek / custom-*) get the three their
// protocol/apiToolLoop tool loop supports (teamStatus, crossTeam, teamDispatch). Other partners (and a
// browser / old preload without the bridge) render nothing. The state lives in main
// (`<userData>/tool-delivery/settings.json`).
//
// S192 note: the locale keys (`partner.tools.*`) were added in S193/S195; the built-in zh-CN
// text below stays as a fallback for missing keys.
import { useCallback, useEffect, useState } from 'react';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { toolDeliveryBridge } from '@/lib/toolDelivery';
import { openSettingsSection } from '@/lib/settingsNav';
import {
  DEFAULT_PARTNER_TOOL_SWITCHES,
  partnerToolDeliveryKinds,
  type PartnerToolSwitches,
  type ToolDeliveryKind,
} from '../../../shared/toolDelivery/types';

const LABELS: Record<ToolDeliveryKind, { key: string; fallback: string }> = {
  skills: { key: 'partner.tools.skills', fallback: '技能' },
  knowledge: { key: 'partner.tools.knowledge', fallback: '知识库' },
  teamStatus: { key: 'partner.tools.teamStatus', fallback: '团队状态' },
  imageGen: { key: 'partner.tools.imageGen', fallback: '图片和视频生成' },
  crossTeam: { key: 'partner.tools.crossTeam', fallback: '跨团队发消息' },
  appTools: { key: 'partner.tools.appTools', fallback: '定时任务和提议' },
  teamDispatch: { key: 'partner.tools.teamDispatch', fallback: '互相派工' },
};

/** `t(key)` with a built-in fallback while the locale files do not carry the key yet. */
function useToolText() {
  const { t } = useI18n();
  return useCallback(
    (key: string, fallback: string): string => {
      const raw = t(key as MessageKey);
      return typeof raw === 'string' && raw !== '' ? raw : fallback;
    },
    [t],
  );
}

export function PartnerToolSwitches({ partnerId }: { partnerId: string }) {
  const tr = useToolText();
  const bridge = toolDeliveryBridge();
  const kinds = partnerToolDeliveryKinds(partnerId);
  const enabled = kinds.length > 0 && bridge !== null;
  const [switches, setSwitches] = useState<PartnerToolSwitches>(() => ({ ...DEFAULT_PARTNER_TOOL_SWITCHES }));
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  // null until state() answers. The main process resolves the build default and launch override.
  // On a failure to reach main we keep the block visible (all-on defaults) plus the alert below.
  const [gateOpen, setGateOpen] = useState<boolean | null>(null);

  useEffect(() => {
    if (!enabled || !bridge) return;
    let alive = true;
    setLoaded(false);
    setFailed(false);
    setGateOpen(null);
    void bridge
      .state()
      .then((res) => {
        if (!alive) return;
        if (res.ok) {
          setGateOpen(res.data.active === true);
          if (res.data.active !== true) return;
          const stored = res.data.partners[partnerId];
          if (stored) setSwitches(stored);
          else setSwitches({ ...DEFAULT_PARTNER_TOOL_SWITCHES });
        } else {
          setGateOpen(true);
          setFailed(true);
        }
      })
      .catch(() => {
        if (!alive) return;
        setGateOpen(true);
        setFailed(true);
      })
      .finally(() => {
        if (alive) setLoaded(true);
      });
    return () => {
      alive = false;
    };
  }, [enabled, bridge, partnerId]);

  if (!enabled || !bridge || gateOpen === null) return null;

  const manageLabel = tr('partner.tools.manageSkills', '管理技能');
  const manageSkills = () => openSettingsSection('skills');
  const showSkills = kinds.includes('skills');

  // S197 (#120): with the delivery gate off the whole block stays hidden, so the skills entry
  // stays at the bottom of the partner settings card (PartnerToolSwitches is its last child).
  if (gateOpen !== true) {
    if (!showSkills) return null;
    return (
      <div className="ps-tools ps-tools-manage" data-partner={partnerId}>
        <div className="ps-tools-row">
          <button type="button" className="link-btn" onClick={manageSkills}>
            {manageLabel}
          </button>
        </div>
      </div>
    );
  }

  const toggle = async (kind: ToolDeliveryKind, checked: boolean): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const res = await bridge.setPartner(partnerId, { [kind]: checked });
      if (res.ok) {
        if (res.data.active !== true) {
          setGateOpen(false);
          return;
        }
        const stored = res.data.partners[partnerId];
        setSwitches(stored ? stored : (prev) => ({ ...prev, [kind]: checked }));
      } else {
        setFailed(true);
      }
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const title = tr('partner.tools.title', '可用的工具');
  return (
    <div className="ps-tools" data-partner={partnerId}>
      <span className="ps-label">{title}</span>
      <div className="ps-tools-row" role="group" aria-label={title}>
        {kinds.map((kind) => (
          <label key={kind} className="cp-check">
            <input
              type="checkbox"
              checked={switches[kind]}
              disabled={!loaded || busy}
              onChange={(e) => void toggle(kind, e.target.checked)}
            />
            {tr(LABELS[kind].key, LABELS[kind].fallback)}
          </label>
        ))}
      </div>
      <span className="ps-tools-hint">{tr('partner.tools.hint', '关掉的工具不会给这位伙伴用。')}</span>
      {/* S197 (#120): entry to the skills card in Settings. API partners never get skills. */}
      {showSkills ? (
        <div className="ps-tools-row">
          <button type="button" className="link-btn" onClick={manageSkills}>
            {manageLabel}
          </button>
        </div>
      ) : null}
      {failed ? (
        <span className="ps-tools-err" role="alert">
          {tr('partner.tools.saveFailed', '没保存成功，请再试一次')}
        </span>
      ) : null}
    </div>
  );
}
