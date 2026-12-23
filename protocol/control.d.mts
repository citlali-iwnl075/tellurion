import type { ControlToolCall } from './index.js';
export const controlTools: readonly {
  readonly name: ControlToolCall['name'];
  readonly description: string;
  readonly inputSchema: Readonly<Record<string,unknown>>;
}[];
export function parseControl(name:unknown, args:unknown): ControlToolCall;
export type UiaWriteCall =
  | {name:'desktop_click'; arguments:{viewId:string; controlId:string}}
  | {name:'desktop_type'; arguments:{viewId:string; controlId:string; text:string}};
export type UiaToolCall = Extract<ControlToolCall,{name:'desktop_windows'|'desktop_look'|'desktop_focus'}> | UiaWriteCall;
export const uiaControlTools: typeof controlTools;
export function parseUiaControl(name:unknown, args:unknown): UiaToolCall;
