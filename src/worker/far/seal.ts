import {
  type KeyObject,
  createCipheriv,
  createDecipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync
} from 'node:crypto'

/** Orca keeps what a terminal shows, also on disk. So what goes through one is sealed with keys that only the two ends have, and only while it is open. */
export interface Keys {
  mine: string
  /** `first` is the end that spoke first. */
  with(theirs: string, first: boolean): { seal: Seal; unseal: Seal }
}
type Seal = (n: number, b: Buffer) => Buffer
const TAG = 16
export function keys(): Keys {
  const pair = generateKeyPairSync('x25519'),
    raw = (k: KeyObject) => k.export({ format: 'der', type: 'spki' }).toString('base64'),
    mine = raw(pair.publicKey)
  return {
    mine,
    with: (theirs, first) => {
      const secret = diffieHellman({
          privateKey: pair.privateKey,
          publicKey: createPublicKey({ key: Buffer.from(theirs, 'base64'), format: 'der', type: 'spki' })
        }),
        both = Buffer.from(hkdfSync('sha256', secret, first ? mine + theirs : theirs + mine, 'odbt', 64)),
        [out, back] = first ? [both.subarray(0, 32), both.subarray(32)] : [both.subarray(32), both.subarray(0, 32)],
        iv = (n: number) => {
          const b = Buffer.alloc(12)
          b.writeUIntBE(n, 6, 6)
          return b
        }
      return {
        seal: (n, b) => {
          const c = createCipheriv('aes-256-gcm', out, iv(n))
          return Buffer.concat([c.update(b), c.final(), c.getAuthTag()])
        },
        unseal: (n, b) => {
          const d = createDecipheriv('aes-256-gcm', back, iv(n), { authTagLength: TAG })
          d.setAuthTag(b.subarray(-TAG))
          return Buffer.concat([d.update(b.subarray(0, -TAG)), d.final()])
        }
      }
    }
  }
}
