// Concurrency regressions found by independent review: each holds a promise to force an
// interleaving that once showed or sent a replaced credential. The cross-provider aggregate
// case belongs to pi-tether-core's allowance query, not to this adapter.
import { it, expect, vi, beforeEach, afterEach } from "vitest";
import extension from "../src/index.ts";
import { registerThinking } from "../src/thinking.ts";
import { catalogModels } from "../src/catalog.ts";
const model = catalogModels([
  {
    id: "test",
    abliterated: true,
    context_length: 1048576,
    reasoning_efforts: ["off", "low", "high", "max"],
    reasoning_default: "low",
    pricing: { input_per_m: 1, cached_input_per_m: 0, output_per_m: 2 },
  },
])[0];
beforeEach(() => {
  vi.stubEnv("PI_CODING_AGENT_DIR", "/tmp/pi-refuseless-test-agent");
  vi.stubEnv("PI_OFFLINE", "1");
  vi.stubEnv("REFUSELESS_API_KEY", "");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
function harness() {
  const handlers: Record<string, Function[]> = {};
  const commands: Record<string, any> = {};
  const tools: Record<string, any> = {};
  const listeners: Record<string, Set<Function>> = {};
  let level = "high";
  const pi = {
    events: {
      emit: (c: string, d: unknown) => { for (const h of [...(listeners[c] ?? [])]) h(d); },
      on: (c: string, h: Function) => { (listeners[c] ??= new Set()).add(h); return () => listeners[c].delete(h); },
    },
    registerTool: (t: any) => (tools[t.name] = t),
    getSettings: () => ({}),
    registerProvider: vi.fn(),
    on: (e: string, h: Function) => {
      (handlers[e] ??= []).push(h);
    },
    registerCommand: (name: string, c: any) => (commands[name] = c),
    getThinkingLevel: () => level,
    setThinkingLevel: vi.fn((l) => {
      level = l;
    }),
  };
  const ctx: any = {
    model,
    cwd: "/tmp/pi-refuseless-tests",
    scopedModels: [],
    isProjectTrusted: () => false,
    sessionManager: { getBranch: () => [] },
    ui: { notify: vi.fn(), setStatus: vi.fn() },
    modelRegistry: {
      getApiKeyForProvider: vi.fn().mockResolvedValue("test-value"),
      getAll: () => [model],
    },
  };
  return {
    pi,
    ctx,
    commands,
    tools,
    async emit(event: string, value: any = {}) {
      // Pi's turn_end always carries the turn's final message.
      if (event === "turn_end" && !value.message) value = { ...value, message: { role: "assistant", provider: "refuseless", usage: {} } };
      for (const h of handlers[event] ?? []) await h(value, ctx);
    },
  };
}
const creditsBody = (over: Record<string, unknown> = {}) => ({
  available: 0, balance: 1, reserved: 1, key_limit: null, key_spent: 2, updated_at: 1797292800, ...over,
});
/** A fresh Response per call; a Response body can only be read once. */
const answer = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const lastStatus = (h: ReturnType<typeof harness>) => h.ctx.ui.setStatus.mock.calls.at(-1)?.[1];
import {createRefuselessAllowance, creditsView} from "../src/allowance.ts";
const target={provider:"refuseless"};
const flush=()=>new Promise(r=>setImmediate(r))
function gate<T>() {
 let done!:(v:T)=>void;
 const wait=new Promise<T>(r=>done=r)
 return {wait,done}
}
const seed=()=>answer(creditsBody({available:42,balance:43}));

it("dispatch uses last applied binding",async()=>{
 const h=harness()
 let n=0,key:string|undefined="A";
 const old=gate<string>(),events:any[]=[]
 const a=createRefuselessAllowance(h.pi,()=>++n===3?old.wait:key,(k,change)=>{if(change) events.push(["changed",!!k])});
 vi.stubGlobal("fetch",async (_:any,i:any)=>{events.push(["dispatch",i.headers.authorization,"keyed",a.keyed()]);return seed()});
 const flight=a.reader.read(target,true);
 await flush();expect(n).toBe(3)
 old.done("A");key=undefined;
 const logout=a.reader.read(target,false)
 await Promise.all([flight,logout])
 expect(events).toEqual([["changed",false]])
})
it("footer stale after change applied; a refused selector read looks nothing up",async()=>{
 const h=harness();vi.stubGlobal("fetch",async()=>seed());
 await extension(h.pi as any);
 await h.emit("session_start");await flush()
 expect(lastStatus(h)).toContain("42");
 const old=gate<string>(),lookup=h.ctx.modelRegistry.getApiKeyForProvider
 lookup.mockReturnValueOnce(old.wait).mockResolvedValue("B")
 h.ctx.ui.setStatus.mockClear()
 await h.emit("turn_end");await flush()
 old.done("test-value")
 const calls=lookup.mock.calls.length
 await h.tools.provider_allowance.execute("t",{targets:[{...target,selector:"other"}]})
 expect(lookup.mock.calls.length).toBe(calls) // refused before resolve
 await h.tools.provider_allowance.execute("t",{targets:[target]}); await flush();
 expect(lastStatus(h)).not.toContain("42")
})
it("hold ordinary fetch through logout",async()=>{
 const h=harness();const pending=gate<Response>();vi.stubGlobal("fetch",()=>pending.wait)
 await extension(h.pi as any);
 await h.emit("session_start");await flush()
 h.ctx.modelRegistry.getApiKeyForProvider.mockResolvedValue(undefined)
 pending.done(seed());await flush()
 expect(lastStatus(h)).toBeUndefined();
 expect(h.ctx.ui.setStatus.mock.calls.some((c:any)=>c[1]?.includes("42"))).toBe(false)
})

it("normal shared tool change while old footer cache lookup finishes",async()=>{
 const h=harness();vi.stubGlobal("fetch",async()=>seed());
 await extension(h.pi as any);
 await h.emit("session_start");await flush()
 expect(lastStatus(h)).toContain("42");
 const old=gate<string>(),lookup=h.ctx.modelRegistry.getApiKeyForProvider
 lookup.mockReturnValueOnce(old.wait).mockResolvedValue("B")
 h.ctx.ui.setStatus.mockClear()
 await h.emit("turn_end");await flush()
 old.done("test-value")
 await Promise.resolve()
 const newer=h.tools.provider_allowance.execute("t",{targets:[target]})
 const r=await newer; await flush();
 expect(lastStatus(h)).not.toContain("42")
})
it("ordinary preflight after logout",async()=>{
 const h=harness();vi.stubGlobal("fetch",async()=>seed());
 await extension(h.pi as any);
 await h.emit("session_start");await flush()
 expect(lastStatus(h)).toContain("42")
 const old=gate<string>(),lookup=h.ctx.modelRegistry.getApiKeyForProvider
 lookup.mockReturnValueOnce(old.wait).mockResolvedValue(undefined)
 h.ctx.ui.setStatus.mockClear()
 const preflight=h.emit("before_provider_request",{payload:{messages:[],max_tokens:1e9}})
 await flush()
 old.done("test-value")
 await Promise.resolve()
 const newer=h.tools.provider_allowance.execute("t",{targets:[target]})
 await Promise.all([preflight,newer]); await flush();
 expect(JSON.stringify(h.ctx.ui.notify.mock.calls)).not.toContain("$42")
})

// Lookup 6 is core's settle check after the vendor read; lookup 7 is the command's final
// display validation (after the cold-start reconciliation, the login check, two resolves).
it.each([6, 7])("command validation at lookup %i overlaps a logout",async(at)=>{
 const h=harness();vi.stubGlobal("fetch",async()=>seed());
 await extension(h.pi as any);
 let key:string|undefined="A",n=0
 const old=gate<string>(),lookup=h.ctx.modelRegistry.getApiKeyForProvider
 lookup.mockImplementation(()=>++n===at?old.wait:Promise.resolve(key))
 const cmd=h.commands.refuseless.handler("",h.ctx)
 await vi.waitFor(()=>expect(n).toBe(at));
 old.done("A");key=undefined;
 await Promise.resolve()
 const newer=h.tools.provider_allowance.execute("t",{targets:[target]})
 await Promise.all([cmd,newer]); await flush()
 expect(JSON.stringify(h.ctx.ui.notify.mock.calls)).not.toContain("$42")
})
