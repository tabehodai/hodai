type CredentialContext = {
  cohortId: string;
  memberId: string;
};

export function sealCredential(wrappingKey: string, input: CredentialContext & { key: string }): string;
export function openCredential(wrappingKey: string, input: CredentialContext & { credential: string }): string;
