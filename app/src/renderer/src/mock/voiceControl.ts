// S466: pretend push-to-talk for design review. No key, microphone, model or window is touched.
import type { VoiceApproval, VoiceControlBridge, VoiceOutcome, VoiceState } from '../../../shared/control/voiceControl';
import { setDesktopTaskBridge } from '@/lib/desktopTask';
import { setVoiceControlBridge } from '@/lib/voiceTalk';

const OUTCOMES: VoiceOutcome[] = ['done', 'cancelled', 'clarify', 'unknown'];

export function startVoiceDemo(what: string) {
  const yes = async () => true;
  const expiresAt = Date.now() + 3600_000;
  const typing = what === 'type';
  const approval: VoiceApproval = {
    id: 'voice-demo', resourceVersion: '1', operation: typing ? 'desktop_type' : 'desktop_click', expiresAt,
    summary: typing ? '在「记事本」的「文本编辑器」里输入文字' : '在「记事本」点击「保存」',
  };
  const bridge: VoiceControlBridge = {
    onState: cb => {
      const text = '点一下记事本的保存';
      const timer = setTimeout(() => {
        cb({ id: 'demo', phase: 'recording' });
        if (what !== 'recording') cb({ id: 'demo', phase: what, text } as VoiceState);
      }, 50);
      return () => clearTimeout(timer);
    },
    audio: yes, heard: yes, cancel: yes, decide: yes,
    onApproval: cb => {
      const timer = what === 'click' || typing ? setTimeout(() => cb(approval), 50) : undefined;
      return () => clearTimeout(timer);
    },
    onOutcome: cb => {
      const outcome = OUTCOMES.find(o => o === what);
      const timer = outcome ? setTimeout(() => cb(outcome), 50) : undefined;
      return () => clearTimeout(timer);
    },
  };
  if (typing) {
    setDesktopTaskBridge({
      send: async () => ({ ok: false, code: 'ERROR' }), stop: async () => false,
      pendingInput: async () => ({ text: '明天下午三点开会\n记得带报告', expiresAt }),
    });
  }
  setVoiceControlBridge(bridge);
}
