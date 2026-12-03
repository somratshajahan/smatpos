function generateSlug(text) {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

async function ensureUniqueSlug(db, baseSlug, collectionName = "platform_users") {
  let slug = baseSlug;
  let counter = 1;
  
  while (true) {
    const existing = await db.collection(collectionName).findOne({ slug });
    if (!existing) break;
    slug = `${baseSlug}-${counter}`;
    counter++;
  }
  
  return slug;
}

export { generateSlug, ensureUniqueSlug };