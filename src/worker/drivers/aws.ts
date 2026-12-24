import { defaultProvider } from '@aws-sdk/credential-provider-node'
import { signIn } from '../../shared/url.ts'
import { type ConnectConfig, DbError } from './base.ts'

export interface AwsKeys {
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
}
/** Keys typed into the source, or those the AWS settings of this computer give, which are renewed when they run out. */
export async function awsKeys({ user, password, options, source }: ConnectConfig): Promise<() => Promise<AwsKeys>> {
  const aws = signIn(source)
  if (aws.auth !== 'profile') {
    if (!user || !password) throw new DbError('Enter the access key ID and the secret access key')
    return async () => ({ accessKeyId: user, secretAccessKey: password, sessionToken: options['sessionToken'] })
  }
  const keys = defaultProvider(aws.profile ? { profile: aws.profile } : {})
  // Asked for now, so that a missing profile is what the error says.
  try {
    await keys()
  } catch (e: any) {
    throw new DbError(e.message, { code: e.name })
  }
  return keys
}
