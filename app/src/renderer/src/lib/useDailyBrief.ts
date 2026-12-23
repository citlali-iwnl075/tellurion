import { useEffect } from 'react';
import { importBriefs } from './dailyBrief';
import { serviceBridge } from './service';

// S189 stored the schedule only in this origin. Import after the desktop
// service starts. Browser previews must never consume the migration marker.
export function useDailyBriefMigration(): void {
  useEffect(() => {
    const bridge = serviceBridge();
    if (!bridge?.saveBrief || !('tellurion' in window)) return;
    let active = true;
    let importing = false;
    const ready = async ({state}: {state:string}) => {
      if (!active || state !== 'ready' || importing) return;
      importing = true;
      try { await importBriefs(bridge, localStorage); }
      catch { /* Keep the original settings and retry on the next ready event. */ }
      finally { importing = false; }
    };
    const off = bridge.onStatus(ready);
    void bridge.status().then(ready).catch(()=>{});
    return () => { active = false; off(); };
  }, []);
}
