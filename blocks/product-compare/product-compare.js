import { search } from '@dropins/storefront-product-discovery/api.js';
import { Image, PriceRange, provider as UI } from '@dropins/tools/components.js';
import { readBlockConfig, toClassName } from '../../scripts/aem.js';

// Initializer sets the Catalog Service endpoint used by search()
import '../../scripts/initializers/search.js';

const MAX_SKUS = 3;
const IMAGE_WIDTH = 300;

// search() broadcasts search/loading + search/result on the event bus.
// A dedicated scope keeps those events away from any PLP SearchResults
// container listening on the default scope on the same page.
const SEARCH_SCOPE = 'product-compare';

/**
 * Parses an authored comma-separated cell into a clean list.
 * readBlockConfig returns an array when the cell has multiple paragraphs,
 * so both shapes are normalised to a single comma-separated string first.
 * @param {string|string[]} value
 * @returns {string[]}
 */
function parseList(value) {
  const raw = Array.isArray(value) ? value.join(',') : (value || '');
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * Fetches products for the given SKUs and pairs each requested SKU with its
 * product, preserving the authored order. SKUs with no match get product: null.
 * @param {string[]} skus
 * @returns {Promise<{ sku: string, product: object|null }[]>}
 */
async function fetchProducts(skus) {
  const { items = [] } = await search(
    {
      phrase: '',
      filter: [{ attribute: 'sku', in: skus }],
      pageSize: skus.length,
    },
    { scope: SEARCH_SCOPE },
  );

  // Case-insensitive match so an author typing "adb125" still finds "ADB125"
  const bySku = new Map(items.map((item) => [item.sku.toLowerCase(), item]));
  return skus.map((sku) => ({ sku, product: bySku.get(sku.toLowerCase()) ?? null }));
}

/**
 * Finds an authored attribute on a product, matching either the attribute
 * code (e.g. "color") or its storefront label (e.g. "Color"), case-insensitively.
 * @param {object} product
 * @param {string} key
 * @returns {object|undefined}
 */
function findAttribute(product, key) {
  const needle = key.toLowerCase();
  return product.attributes?.find(
    (attr) => attr.name?.toLowerCase() === needle || attr.label?.toLowerCase() === needle,
  );
}

function formatAttributeValue(value) {
  if (value == null || value === '') return '—';
  if (Array.isArray(value)) return value.join(', ') || '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return String(value);
}

/**
 * Maps a Catalog Service product to PriceRange props. Simple products expose
 * `price`; complex products expose `priceRange`. PriceRange collapses to a
 * single price when minimumAmount === maximumAmount.
 * @param {object} product
 * @returns {object|null}
 */
function getPriceProps(product) {
  const min = product.price?.final?.amount ?? product.priceRange?.minimum?.final?.amount;
  const max = product.price?.final?.amount ?? product.priceRange?.maximum?.final?.amount;
  if (min?.value == null) return null;
  return {
    currency: min.currency,
    minimumAmount: min.value,
    maximumAmount: max?.value ?? min.value,
  };
}

function createCell(tag, className, text) {
  const cell = document.createElement(tag);
  if (className) cell.className = className;
  if (text != null) cell.textContent = text;
  return cell;
}

/**
 * Mounts an SDK component into a cell, falling back to plain text so one
 * failed render doesn't break the rest of the table.
 */
async function mountInto(cell, Component, props, fallbackText) {
  try {
    await UI.render(Component, props)(cell);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('product-compare: failed to render component', error);
    cell.textContent = fallbackText;
  }
}

export default async function decorate(block) {
  // readBlockConfig normalises row names with toClassName:
  // "SKUs" -> "skus", "Attributes" -> "attributes"
  const config = readBlockConfig(block);
  const allSkus = parseList(config.skus);
  const attributeKeys = [...new Set(parseList(config.attributes))];

  if (allSkus.length > MAX_SKUS) {
    // eslint-disable-next-line no-console
    console.warn(
      `product-compare: ${allSkus.length} SKUs authored, only the first ${MAX_SKUS} will be compared.`,
      allSkus,
    );
  }

  // De-duplicate so a repeated SKU doesn't waste a compare slot
  const skus = [...new Set(allSkus)].slice(0, MAX_SKUS);

  block.textContent = '';

  if (!skus.length) {
    block.append(createCell('p', 'product-compare-message', 'No SKUs configured for comparison.'));
    return;
  }

  let results;
  try {
    results = await fetchProducts(skus);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('product-compare: product search failed', error);
    block.append(createCell('p', 'product-compare-message', 'Unable to load products for comparison.'));
    return;
  }

  const notFoundSkus = results.filter(({ product }) => !product).map(({ sku }) => sku);
  if (notFoundSkus.length) {
    // eslint-disable-next-line no-console
    console.warn('product-compare: no product found for SKU(s):', notFoundSkus);
  }
  block.dataset.notFoundSkus = notFoundSkus.join(',');

  // Row label for an authored attribute: prefer the storefront label from the
  // first product that has it, otherwise show what the author typed.
  const attributeRows = attributeKeys.map((key) => {
    const match = results
      .map(({ product }) => product && findAttribute(product, key))
      .find(Boolean);
    return {
      // Authored keys may be labels with spaces; keep class names valid
      key: `attr-${toClassName(key)}`,
      label: match?.label || key,
      fill: (cell, product) => {
        cell.textContent = formatAttributeValue(findAttribute(product, key)?.value);
      },
    };
  });

  const mounts = [];
  const rows = [
    {
      key: 'image',
      label: 'Image',
      fill: (cell, product) => {
        const src = product.images?.[0]?.url;
        if (!src) {
          cell.textContent = 'No image';
          return;
        }
        mounts.push(mountInto(cell, Image, {
          src,
          alt: product.name,
          params: { width: IMAGE_WIDTH },
        }, 'No image'));
      },
    },
    {
      key: 'name',
      label: 'Name',
      // Product names act as column headers for the cells below them
      cellTag: 'th',
      fill: (cell, product) => {
        cell.scope = 'col';
        cell.textContent = product.name || product.sku;
      },
    },
    {
      key: 'price',
      label: 'Price',
      fill: (cell, product) => {
        const priceProps = getPriceProps(product);
        if (!priceProps) {
          cell.textContent = 'Price unavailable';
          return;
        }
        mounts.push(mountInto(cell, PriceRange, priceProps, 'Price unavailable'));
      },
    },
    ...attributeRows,
  ];

  const table = document.createElement('table');
  const tbody = document.createElement('tbody');

  rows.forEach((row, rowIndex) => {
    const tr = document.createElement('tr');
    tr.className = `product-compare-row-${row.key}`;

    const rowHeader = createCell('th', 'product-compare-label', row.label);
    rowHeader.scope = 'row';
    tr.append(rowHeader);

    results.forEach(({ sku, product }) => {
      if (!product) {
        // One cell spanning the whole column for a missing SKU
        if (rowIndex === 0) {
          const missing = createCell('td', 'product-compare-not-found');
          missing.rowSpan = rows.length;
          const message = createCell('p', null, 'Product not found');
          const skuLine = createCell('p', 'product-compare-not-found-sku', sku);
          missing.append(message, skuLine);
          tr.append(missing);
        }
        return;
      }
      const cell = createCell(row.cellTag || 'td', `product-compare-cell product-compare-${row.key}`);
      row.fill(cell, product);
      tr.append(cell);
    });

    tbody.append(tr);
  });

  table.append(tbody);

  const wrapper = document.createElement('div');
  wrapper.className = 'product-compare-scroll';
  wrapper.append(table);
  block.append(wrapper);

  await Promise.all(mounts);
}
