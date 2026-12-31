// A sent copy is keyed on the provider's id under a placeholder domain. The
// real Message-ID is not used: mail sent to the mailbox itself also arrives
// inbound under that id, and the two rows would collide. Cloudflare ids are
// whole Message-IDs, "<id@domain>"; Resend's, still being repaired, are bare.
// Ingest maps the ids a reply refers to the same way, to find the sent copy.
/** @param {string} providerId */
export function sentCopyMessageId(providerId) {
  const cloudflareId = /^<(.+)>$/.exec(providerId)?.[1];
  return cloudflareId
    ? `<${cloudflareId.replaceAll('@', '.')}@cloudflare.cookie-web>`
    : `<${providerId}@resend.cookie-web>`;
}
