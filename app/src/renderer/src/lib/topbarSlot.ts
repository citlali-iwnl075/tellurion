import { createContext } from 'react';

/**
 * S188/S200: the team room's tools (`.team-top`) live inside the title bar now instead of a bar of
 * their own above the team room. `TopBar` renders an empty `.tb-team` slot on the team screen;
 * `App` hands that element down through this context and `TeamScreen` portals its `.team-top`
 * markup into it. `null` when TeamScreen is rendered on its own (unit tests, previews) or on a
 * phone (narrow title bar) — it then keeps the row in place, exactly as before.
 */
export const TopBarTeamSlot = createContext<HTMLElement | null>(null);
