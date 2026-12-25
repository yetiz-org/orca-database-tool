import { readFile } from 'node:fs/promises'

/** What the program on the other machine is told. */
export interface Given {
  /** Runs SQLite and nothing else, for another one of these. */ role?: 'lite'
  /** The key of this end, where others may read along. */ key?: string
  code: string
  boot: string
}
/** Waits a minute for a line of input with the program in it, then runs that. It has no quotes, backslashes or exclamation marks, which shells may take for their own. */
const BOOT =
    'const i=process.stdin;if(i.isTTY)i.setRawMode(true);let t=``;const k=setTimeout(()=>process.exit(),60000);const f=d=>{t+=d.toString(`latin1`);const n=t.search(/[^ -~]/);if(n<0)return;clearTimeout(k);i.off(`data`,f);i.pause();const[o,code]=t.slice(0,n).split(`.`);globalThis.odbt={...JSON.parse(Buffer.from(o,`base64`)),code,boot:process.env.ODBT_BOOT};import(`data:text/javascript;base64,`+code)};i.on(`data`,f);console.log(`~`+`up.`)',
  /** Orca brings a Node.js of its own to a server; else there may be another one, or the desktop app, which can act as one. Those with SQLite in them go first. */
  FIND =
    'export ODBT_BOOT="$1" ELECTRON_RUN_AS_NODE=1; p=$(readlink /proc/$PPID/exe 2>/dev/null || ps -o comm= -p $PPID); for t in "$2" 0; do for n in "${p%/*/bin/*}"/runtimes/node-*/bin/node "$HOME"/.orca-remote/runtimes/node-*/bin/node node /usr/local/bin/node /opt/homebrew/bin/node "$HOME"/.nvm/versions/node/*/bin/node "$HOME"/.volta/bin/node /opt/Orca/orca-ide /Applications/Orca.app/Contents/MacOS/Orca; do command -v "$n" >/dev/null 2>&1 && "$n" -e "$t" >/dev/null 2>&1 && exec "$n" -e "$1"; done; done; echo "~"none.; sleep 1'
/** For a shell there. It says `~up.` when it waits for the program, or `~none.` */
export const START = ` exec sh -c '${FIND}' odbt '${BOOT}' 'require("node:sqlite")'`
/** The line to give it then. */
export async function program(o: { key?: string }): Promise<string> {
  const code = await readFile(new URL('./helper.mjs', import.meta.url))
  return `${Buffer.from(JSON.stringify(o)).toString('base64')}.${code.toString('base64')}\n`
}
