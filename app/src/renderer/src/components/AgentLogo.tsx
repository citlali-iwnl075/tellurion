/**
 * S405: the own mark of every "More agents" CLI, one colour on the partner colour like BrandLogo.
 * Files in assets/agents are named by catalog id (sources in THIRD_PARTY_NOTICES). They are drawn as
 * a mask because they come in many shapes; inlined, since a file:// page may not mask with files.
 */
const files = import.meta.glob<string>('../assets/agents/*.svg', { eager: true, query: '?raw', import: 'default' });
const MASKS = new Map(
  Object.entries(files).map(([path, svg]) => [
    path.slice(path.lastIndexOf('/') + 1, -4),
    `url("data:image/svg+xml,${encodeURIComponent(svg)}")`,
  ]),
);

export const hasAgentLogo = (id: string) => MASKS.has(id);

export function AgentLogo({ id }: { id: string }) {
  const mask = MASKS.get(id);
  return mask ? <span className="p-logo agent-logo" data-agent={id} style={{ maskImage: mask }} aria-hidden="true" /> : null;
}
