function getPage(items, page, pageSize) {
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(pageSize) || pageSize < 1) {
    throw new RangeError("Page and page size must be positive integers.");
  }
  const offset = page * pageSize;
  return items.slice(offset, offset + pageSize);
}

module.exports = { getPage };
