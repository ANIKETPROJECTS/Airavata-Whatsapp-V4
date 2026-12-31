export const MAX_META_TEMPLATE_BODY_CHARACTERS = 1024;

export function exceedsMetaTemplateBodyLimit(body: unknown): boolean {
  return typeof body === "string" && body.length > MAX_META_TEMPLATE_BODY_CHARACTERS;
}
