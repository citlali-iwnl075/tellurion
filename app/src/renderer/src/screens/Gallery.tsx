import { PARTNERS } from '@/mock/data';
import { PartnerCard, PartnerChipBar } from '@/components/PartnerCard';
import { usePartners } from '@/lib/partnerSettings';
import { PetWidget } from '@/components/Pet';
import { PartnerSettingsList } from '@/components/PartnerSettings';
import { AvatarSettingsCard } from '@/components/AvatarSettings';
import { ProviderSettingsCard } from '@/components/ProviderSettings';
import { HousematesImportCard } from '@/components/HousematesImport';
import { ParallelView, TeamViewToggle } from '@/screens/team/ParallelView';

/** Dev-only component sheet for screenshots (open with ?screen=gallery). Not reachable from the UI. */
function ParallelPreview() {
  return (
    <div style={{ height: '100vh', display: 'flex', flexDirection: 'column', gap: 10, padding: 14, boxSizing: 'border-box' }}>
      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
        <TeamViewToggle view="parallel" onChange={() => {}} />
      </div>
      <div style={{ flex: 1, minHeight: 0 }}>
        <ParallelView teamId="gallery" />
      </div>
    </div>
  );
}

export function Gallery() {
  if (new URLSearchParams(location.search).get('part') === 'parallel') return <ParallelPreview />;
  return <GallerySheet />;
}

function GallerySheet() {
  const partners = usePartners(PARTNERS, 'gallery');
  return (
    <div style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 24 }}>
      <div style={{ display: 'flex', gap: 24, alignItems: 'flex-end' }}>
        <PetWidget mode="inline" onOpen={() => {}} onHide={() => {}} />
        <PetWidget mode="inline" onOpen={() => {}} onHide={() => {}} defaultOpen />
      </div>
      <div className="card" style={{ maxWidth: 560, padding: 16 }}>
        <PartnerSettingsList />
      </div>
      <div style={{ maxWidth: 560 }}>
        <ProviderSettingsCard />
      </div>
      <div style={{ maxWidth: 560 }}>
        <AvatarSettingsCard />
      </div>
      <div style={{ maxWidth: 560 }}>
        <HousematesImportCard />
      </div>
      <PartnerChipBar partners={partners} teamId="gallery" />
      <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap' }}>
        {partners.map((p) => (
          <div key={p.id} style={{ position: 'relative', width: 340, height: 300 }}>
            <PartnerCard partner={p} teamId="gallery" onClose={() => {}} />
          </div>
        ))}
      </div>
    </div>
  );
}
