import { barcodeSvgGeometry, encodeBarcode } from '../../lib/barcode';
import { formatMoney } from '../inventory/lib';

/**
 * A printable barcode label, laid out in millimetres so the printed symbol measures the same on a
 * thermal label printer and on a sheet of A4 sticker stock.
 */
export function BarcodeLabel({
  product,
  quantity,
  showPrice,
  symbology,
}: {
  product: {
    name: string;
    sku: string | null;
    barcode: string;
    sellingPriceKobo: number;
    baseUnitSymbol: string;
  };
  quantity: number;
  showPrice: boolean;
  symbology: string;
}) {
  const encoded = encodeBarcode(product.barcode);
  return (
    <div className="barcode-label-sheet">
      {Array.from({ length: quantity }, (_, index) => (
        <article className="barcode-label" key={index}>
          <div className="barcode-label-name">{product.name}</div>
          {product.sku && <div className="barcode-label-sku">{product.sku}</div>}
          {encoded ? (
            <BarcodeSymbol text={product.barcode} heightMm={12} />
          ) : (
            <div className="barcode-label-unprintable">
              This code is not a standard symbology; no symbol is printed.
            </div>
          )}
          <div className="barcode-label-code">{product.barcode}</div>
          <div className="barcode-label-footer">
            <span>{symbology.toUpperCase()}</span>
            {showPrice && (
              <span>
                {formatMoney(product.sellingPriceKobo)} / {product.baseUnitSymbol}
              </span>
            )}
          </div>
        </article>
      ))}
    </div>
  );
}

/** An inline SVG symbol from the pure encoders. No image, no network, no barcode service. */
export function BarcodeSymbol({ text, heightMm = 14 }: { text: string; heightMm?: number }) {
  const encoded = encodeBarcode(text);
  if (!encoded) return <span className="barcode-unprintable">Unsupported barcode: {text}</span>;
  const geometry = barcodeSvgGeometry(encoded, heightMm);
  return (
    <svg
      className="barcode-symbol"
      viewBox={geometry.viewBox}
      width={`${geometry.widthMm}mm`}
      height={`${geometry.heightMm}mm`}
      role="img"
      aria-label={`Barcode ${text}`}
      preserveAspectRatio="none"
    >
      <rect x={0} y={0} width={geometry.widthMm} height={geometry.heightMm} fill="#fff" />
      {geometry.bars.map((bar, index) => (
        <rect
          key={index}
          x={bar.x}
          y={0}
          width={bar.width}
          height={geometry.heightMm}
          fill="#000"
        />
      ))}
    </svg>
  );
}
