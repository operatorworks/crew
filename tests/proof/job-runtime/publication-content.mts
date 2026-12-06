const literal = "Owned publication é 🪶\n";
export const publicationTitle = "Owned draft é 🪶";
export const publicationDraftBody = literal + "\u0001".repeat(60000 - Buffer.byteLength(literal));
export const publicationReplyBody = literal + "\u0002".repeat(60000 - Buffer.byteLength(literal));
