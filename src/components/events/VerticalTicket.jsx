import { useRef, useState, useEffect, useMemo } from "react";
import { QRCodeSVG } from "qrcode.react";
import html2canvas from "html2canvas";
import { Image as ImageIcon, FileText, Loader2, Lock } from "lucide-react";
import { useLocalized } from "@/lib/LanguageContext";
import { formatLocalizedDate } from "@/lib/localize";
import { tierSlotCount } from "@/utils/ticketCount";
import { loadCroppedPosterDataUrl } from "@/utils/ticketImageHelper";

// Crisp Code-128 style linear barcode printed in black ink on the ticket stub
function TicketBarcode({ value = "JNE-PASS", width = 184, height = 30 }) {
  const bars = useMemo(() => {
    const str = String(value || "JNE-PASS");
    let seed = 0;
    for (let i = 0; i < str.length; i++) {
      seed = (seed * 31 + str.charCodeAt(i) * (i + 3)) >>> 0;
    }
    const count = 54;
    const list = [];
    for (let i = 0; i < count; i++) {
      const h = ((seed + i * 2654435761) >>> 0) % 100;
      const filled = i < 2 || i >= count - 2 ? i % 2 === 0 : h < 54;
      const thick = h % 5 === 0 ? 1.4 : 0.78;
      list.push({ filled, thick });
    }
    return list;
  }, [value]);

  const step = width / bars.length;

  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} xmlns="http://www.w3.org/2000/svg" style={{ display: "block" }}>
      {bars.map((bar, idx) =>
        bar.filled ? (
          <rect
            key={idx}
            x={idx * step}
            y={0}
            width={Math.max(1, step * bar.thick * 0.72)}
            height={height}
            fill="#111118"
          />
        ) : null
      )}
    </svg>
  );
}

// True SVG die-cut concave semicircular side notches + perforated tear line
function HorizontalNotchBridge({ width = 356, topColor = "#ffffff", bottomColor = "#f7f7fa" }) {
  const h = 28;
  const r = 13;
  const mid = h / 2;

  return (
    <svg
      width={width}
      height={h}
      viewBox={`0 0 ${width} ${h}`}
      xmlns="http://www.w3.org/2000/svg"
      style={{ display: "block", width: `${width}px`, height: `${h}px`, marginTop: "-1px", marginBottom: "-1px" }}
    >
      {/* Top half with concave left & right semicircular cutouts */}
      <path
        d={`M 0 0 L ${width} 0 L ${width} ${mid - r} A ${r} ${r} 0 0 0 ${width - r} ${mid} L ${r} ${mid} A ${r} ${r} 0 0 0 0 ${mid - r} Z`}
        fill={topColor}
      />
      {/* Bottom half with concave left & right semicircular cutouts */}
      <path
        d={`M ${r} ${mid} L ${width - r} ${mid} A ${r} ${r} 0 0 0 ${width} ${mid + r} L ${width} ${h} L 0 ${h} L 0 ${mid + r} A ${r} ${r} 0 0 0 ${r} ${mid} Z`}
        fill={bottomColor}
      />
      {/* Fine tear-off perforation line */}
      <line
        x1={r + 8}
        y1={mid}
        x2={width - r - 8}
        y2={mid}
        stroke="#d4d4dc"
        strokeWidth="1.5"
        strokeDasharray="5 4"
      />
    </svg>
  );
}

export default function VerticalTicket({
  booking,
  event,
  attendeeName,
  tierLabel,
  ticketId,
  price,
  isPreview = false,
  showActions = false,
  showDone = true,
  onDone,
}) {
  const ticketRef = useRef(null);
  const wrapperRef = useRef(null);
  const actionsRef = useRef(null);
  const [downloading, setDownloading] = useState(false);
  const [downloadType, setDownloadType] = useState(null); // "image" | "pdf"
  const [croppedPoster, setCroppedPoster] = useState(null);
  const { t, lang, getField, translate } = useLocalized();

  const TICKET_WIDTH = 356;
  const POSTER_HEIGHT = 142;

  const effectiveEvent = event || booking?.event || null;
  const posterUrl = effectiveEvent?.image_url || "";

  // Pre-crop hero poster to exact 356x142 cover ratio so html2canvas never distorts it
  useEffect(() => {
    let cancelled = false;
    if (!posterUrl) {
      setCroppedPoster(null);
      return;
    }
    loadCroppedPosterDataUrl(posterUrl, TICKET_WIDTH, POSTER_HEIGHT).then((heroUrl) => {
      if (!cancelled) setCroppedPoster(heroUrl);
    });
    return () => {
      cancelled = true;
    };
  }, [posterUrl]);

  useEffect(() => {
    if (showActions) {
      const timer = setTimeout(() => {
        actionsRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
      }, 400);
      return () => clearTimeout(timer);
    }
  }, [showActions]);

  const effectiveTicketId = ticketId || booking?.ticket_id || "";
  const hasRealTicketId = Boolean(effectiveTicketId) && !isPreview;
  const displayAttendee = (attendeeName || booking?.attendee_name || "Guest").trim() || "Guest";
  const displayTier = tierLabel || booking?.tier_label || "Standard";
  const displayPrice = price !== undefined ? Number(price) : Number(booking?.tier_price ?? 0);
  const currency = booking?.currency || effectiveEvent?.currency || "XAF";
  const admitCount = Math.max(1, tierSlotCount(displayTier));

  const eventDate = effectiveEvent?.date ? new Date(effectiveEvent.date) : null;
  const dateStr = eventDate ? formatLocalizedDate(effectiveEvent.date, "EEE, d MMM yyyy", lang) : "TBA";
  const timeStr = eventDate ? formatLocalizedDate(effectiveEvent.date, "HH:mm", lang) : "TBA";
  const eventTitle = effectiveEvent
    ? getField(effectiveEvent, "title")
    : (booking?.event_title ? translate(booking.event_title) : "Special Event");
  const subtitle = effectiveEvent?.artist_or_movie ? translate(effectiveEvent.artist_or_movie) : "";
  const venueText = [
    effectiveEvent ? getField(effectiveEvent, "venue") : translate(booking?.venue || "TBA"),
    effectiveEvent?.city ? translate(effectiveEvent.city) : "",
  ]
    .filter(Boolean)
    .join(" · ");

  // Match tier perks from event definition if available
  const includedPerks = useMemo(() => {
    const tiers = effectiveEvent?.ticket_tiers;
    if (!Array.isArray(tiers) || tiers.length === 0) return [];
    const tierNorm = displayTier.replace(/^\d+x\s*/i, "").trim().toLowerCase();
    const match = tiers.find((tr) => (tr.label || "").trim().toLowerCase() === tierNorm);
    if (!match) return [];
    const perks = [];
    if (match.headphones_included) perks.push(t.headphones || "Headphones");
    if (match.seat_included) perks.push(t.seatBlanket || "Seat / Blanket");
    if (match.snack_included) perks.push(t.popcornSnack || "Popcorn / Snack");
    if (match.drink_included) perks.push(t.drink || "Drink");
    if (Array.isArray(match.inclusions)) {
      match.inclusions.forEach((inc) => {
        if (!["Headphones", "Seat / Blanket", "Popcorn / Snack", "Drink"].includes(inc)) {
          perks.push(translate(inc));
        }
      });
    }
    return perks.slice(0, 4);
  }, [effectiveEvent, displayTier, t, translate]);

  // Responsive scaling using true rendered height
  useEffect(() => {
    const handleResize = () => {
      if (!wrapperRef.current || !ticketRef.current) return;
      const parentWidth = wrapperRef.current.offsetWidth;
      const naturalHeight = ticketRef.current.offsetHeight || 560;
      const scale = Math.min(parentWidth / TICKET_WIDTH, 1);
      ticketRef.current.style.transform = `scale(${scale})`;
      ticketRef.current.style.transformOrigin = "top center";
      wrapperRef.current.style.height = `${Math.ceil(naturalHeight * scale)}px`;
    };
    handleResize();
    window.addEventListener("resize", handleResize);
    const timer = setTimeout(handleResize, 120);
    return () => {
      window.removeEventListener("resize", handleResize);
      clearTimeout(timer);
    };
  }, [displayAttendee, displayTier, effectiveTicketId, croppedPoster, includedPerks.length]);

  const captureTicketCanvas = async (transparentBg = true) => {
    const el = ticketRef.current;
    if (!el) return null;

    if (posterUrl && !croppedPoster) {
      const heroUrl = await loadCroppedPosterDataUrl(posterUrl, TICKET_WIDTH, POSTER_HEIGHT);
      if (heroUrl) setCroppedPoster(heroUrl);
    }

    const savedTransform = el.style.transform;
    const savedTransformOrigin = el.style.transformOrigin;
    const savedFilter = el.style.filter;

    el.style.transform = "none";
    el.style.transformOrigin = "top left";
    el.style.filter = "none";

    await new Promise((resolve) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          setTimeout(resolve, 180);
        });
      });
    });

    const captureHeight = el.offsetHeight || 560;

    try {
      const canvas = await html2canvas(el, {
        scale: 3, // 1068px ultra-sharp print-ready PNG
        useCORS: true,
        allowTaint: false,
        backgroundColor: transparentBg ? null : "#111118",
        logging: false,
        width: TICKET_WIDTH,
        height: captureHeight,
        scrollX: 0,
        scrollY: 0,
      });
      return canvas;
    } finally {
      el.style.transform = savedTransform;
      el.style.transformOrigin = savedTransformOrigin;
      el.style.filter = savedFilter;
    }
  };

  const triggerDownload = (url, filename) => {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  const downloadImage = async () => {
    if (!ticketRef.current || downloading) return;
    setDownloading(true);
    setDownloadType("image");

    const filename = `JNE-Ticket-${effectiveTicketId || "ticket"}.png`;

    try {
      const canvas = await captureTicketCanvas(true);
      if (!canvas) throw new Error("Could not render ticket canvas");

      canvas.toBlob(async (blob) => {
        if (!blob) {
          const dataUrl = canvas.toDataURL("image/png");
          triggerDownload(dataUrl, filename);
          setDownloading(false);
          setDownloadType(null);
          return;
        }

        const file = new File([blob], filename, { type: "image/png" });
        if (
          navigator.canShare &&
          navigator.canShare({ files: [file] }) &&
          /iPhone|iPad|iPod|Android/i.test(navigator.userAgent)
        ) {
          try {
            await navigator.share({
              title: "JNE Events Ticket",
              text: `Ticket for ${eventTitle} (${effectiveTicketId})`,
              files: [file],
            });
            setDownloading(false);
            setDownloadType(null);
            return;
          } catch (shareErr) {
            if (shareErr.name === "AbortError") {
              setDownloading(false);
              setDownloadType(null);
              return;
            }
          }
        }

        const blobUrl = URL.createObjectURL(blob);
        triggerDownload(blobUrl, filename);
        setTimeout(() => URL.revokeObjectURL(blobUrl), 3000);
        setDownloading(false);
        setDownloadType(null);
      }, "image/png");
    } catch (err) {
      console.error("Failed to download image ticket", err);
      alert("Could not download ticket automatically. Please take a screenshot of your ticket with the QR code.");
      setDownloading(false);
      setDownloadType(null);
    }
  };

  const downloadPDF = async () => {
    if (!ticketRef.current || downloading) return;
    setDownloading(true);
    setDownloadType("pdf");

    try {
      const canvas = await captureTicketCanvas(false);
      if (!canvas) throw new Error("Could not render ticket canvas");

      const dataUrl = canvas.toDataURL("image/png");
      const pdfW = TICKET_WIDTH + 32;
      const imgH = Math.round((canvas.height / canvas.width) * TICKET_WIDTH);
      const pdfH = imgH + 32;
      const { jsPDF } = await import("jspdf");
      const pdf = new jsPDF({ orientation: "portrait", unit: "px", format: [pdfW, pdfH] });
      pdf.setFillColor(17, 17, 24);
      pdf.rect(0, 0, pdfW, pdfH, "F");
      pdf.addImage(dataUrl, "PNG", 16, 16, TICKET_WIDTH, imgH, undefined, "FAST");
      pdf.save(`JNE-Ticket-${effectiveTicketId || "ticket"}.pdf`);
    } catch (err) {
      console.error("Failed to download PDF ticket", err);
      alert("Could not generate PDF. Please use 'Save Ticket Image (PNG)' or take a screenshot.");
    } finally {
      setDownloading(false);
      setDownloadType(null);
    }
  };

  return (
    <div className="flex flex-col items-center w-full max-w-[356px] mx-auto animate-in fade-in zoom-in-95 duration-300">
      <div ref={wrapperRef} className="w-full relative flex justify-center">
        {/* === MODERN PRINTED PHYSICAL TICKET (Eventbrite / Apple Wallet / Fever Style) === */}
        <div
          ref={ticketRef}
          className="relative select-none shrink-0 flex flex-col"
          style={{
            width: `${TICKET_WIDTH}px`,
            backgroundColor: "transparent",
            filter: "drop-shadow(0 22px 44px rgba(0, 0, 0, 0.55))",
            fontFamily: "system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, sans-serif",
          }}
        >
          {/* ─── TOP MAIN TICKET BODY (Full-Bleed Poster + Crisp White Cardstock) ─── */}
          <div
            style={{
              backgroundColor: "#ffffff",
              borderRadius: "18px 18px 0 0",
              overflow: "hidden",
            }}
          >
            {/* Full-bleed edge-to-edge event artwork */}
            <div
              style={{
                position: "relative",
                width: `${TICKET_WIDTH}px`,
                height: `${POSTER_HEIGHT}px`,
                backgroundColor: "#181825",
                overflow: "hidden",
              }}
            >
              {croppedPoster ? (
                <img
                  src={croppedPoster}
                  alt=""
                  style={{ width: `${TICKET_WIDTH}px`, height: `${POSTER_HEIGHT}px`, display: "block" }}
                />
              ) : posterUrl ? (
                <div
                  style={{
                    position: "absolute",
                    inset: 0,
                    backgroundImage: `url("${posterUrl}")`,
                    backgroundSize: "cover",
                    backgroundPosition: "center 35%",
                  }}
                />
              ) : (
                <div
                  style={{
                    position: "absolute",
                    inset: 0,
                    background: "linear-gradient(135deg, #4c1d95 0%, #1e1b4b 60%, #111827 100%)",
                  }}
                />
              )}

              {/* Subtle top vignette only for brand & admit pills */}
              <div
                style={{
                  position: "absolute",
                  inset: 0,
                  background: "linear-gradient(180deg, rgba(9,9,14,0.52) 0%, rgba(9,9,14,0.08) 45%, rgba(9,9,14,0) 100%)",
                }}
              />

              {/* Top-left Brand Tag */}
              <div
                style={{
                  position: "absolute",
                  top: "12px",
                  left: "14px",
                  display: "flex",
                  alignItems: "center",
                  gap: "6px",
                  backgroundColor: "rgba(9, 9, 14, 0.78)",
                  color: "#ffffff",
                  padding: "4px 10px",
                  borderRadius: "999px",
                  fontSize: "9.5px",
                  fontWeight: 800,
                  letterSpacing: "0.14em",
                  textTransform: "uppercase",
                }}
              >
                <span
                  style={{
                    width: "6px",
                    height: "6px",
                    borderRadius: "50%",
                    backgroundColor: "#8b5cf6",
                    display: "inline-block",
                  }}
                />
                JNE EVENTS
              </div>

              {/* Top-right ADMIT Count Pill */}
              <div
                style={{
                  position: "absolute",
                  top: "12px",
                  right: "14px",
                  backgroundColor: "#ffffff",
                  color: "#09090b",
                  padding: "4px 10px",
                  borderRadius: "999px",
                  fontSize: "9.5px",
                  fontWeight: 900,
                  letterSpacing: "0.12em",
                  textTransform: "uppercase",
                }}
              >
                ADMIT {admitCount}
              </div>
            </div>

            {/* Clean Editorial Ticket Face (No nested boxes — crisp open paper layout) */}
            <div style={{ padding: "16px 20px 10px 20px", backgroundColor: "#ffffff" }}>
              {/* Ticket Tier Eyebrow */}
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "8px",
                  marginBottom: "4px",
                }}
              >
                <span
                  style={{
                    color: "#6d28d9",
                    fontSize: "10px",
                    fontWeight: 800,
                    letterSpacing: "0.12em",
                    textTransform: "uppercase",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {translate(displayTier)}
                </span>
                <span
                  style={{
                    color: hasRealTicketId ? "#059669" : "#71717a",
                    fontSize: "9.5px",
                    fontWeight: 800,
                    letterSpacing: "0.1em",
                    textTransform: "uppercase",
                    flexShrink: 0,
                  }}
                >
                  {hasRealTicketId ? "● CONFIRMED" : "PREVIEW"}
                </span>
              </div>

              {/* Bold Display Event Title */}
              <h2
                style={{
                  color: "#09090b",
                  fontSize: "20px",
                  fontWeight: 800,
                  lineHeight: 1.18,
                  letterSpacing: "-0.025em",
                  margin: 0,
                }}
              >
                {eventTitle}
              </h2>

              {subtitle && (
                <p
                  style={{
                    color: "#52525b",
                    fontSize: "12px",
                    fontWeight: 500,
                    marginTop: "3px",
                    marginBottom: 0,
                  }}
                >
                  {subtitle}
                </p>
              )}

              {/* Crisp Hairline Divider */}
              <div style={{ height: "1px", backgroundColor: "#e4e4e7", margin: "12px 0" }} />

              {/* Open Boarding-Pass Style Metadata Rows */}
              <div style={{ display: "grid", gridTemplateColumns: "1.35fr 0.85fr", gap: "10px 14px" }}>
                <div>
                  <div style={{ color: "#71717a", fontSize: "8.5px", fontWeight: 700, letterSpacing: "0.12em", textTransform: "uppercase" }}>
                    {t.date || "DATE"}
                  </div>
                  <div style={{ color: "#09090b", fontSize: "13px", fontWeight: 700, marginTop: "2px" }}>
                    {dateStr}
                  </div>
                </div>

                <div>
                  <div style={{ color: "#71717a", fontSize: "8.5px", fontWeight: 700, letterSpacing: "0.12em", textTransform: "uppercase" }}>
                    {t.time || "TIME"}
                  </div>
                  <div style={{ color: "#09090b", fontSize: "13px", fontWeight: 700, marginTop: "2px" }}>
                    {timeStr}
                  </div>
                </div>

                <div style={{ gridColumn: "1 / -1" }}>
                  <div style={{ color: "#71717a", fontSize: "8.5px", fontWeight: 700, letterSpacing: "0.12em", textTransform: "uppercase" }}>
                    {t.location || "VENUE"}
                  </div>
                  <div style={{ color: "#09090b", fontSize: "12.5px", fontWeight: 600, marginTop: "2px", lineHeight: 1.28 }}>
                    {venueText || "TBA"}
                  </div>
                </div>

                <div>
                  <div style={{ color: "#71717a", fontSize: "8.5px", fontWeight: 700, letterSpacing: "0.12em", textTransform: "uppercase" }}>
                    {t.ticketAttendeeLabel || "TICKET HOLDER"}
                  </div>
                  <div
                    style={{
                      color: "#09090b",
                      fontSize: "13.5px",
                      fontWeight: 700,
                      marginTop: "2px",
                      wordBreak: "break-word",
                      lineHeight: 1.2,
                    }}
                  >
                    {displayAttendee}
                  </div>
                </div>

                <div>
                  <div style={{ color: "#71717a", fontSize: "8.5px", fontWeight: 700, letterSpacing: "0.12em", textTransform: "uppercase" }}>
                    PRICE
                  </div>
                  <div style={{ color: "#09090b", fontSize: "13px", fontWeight: 800, marginTop: "2px" }}>
                    {displayPrice > 0 ? `${displayPrice.toLocaleString()} ${currency}` : "FREE"}
                  </div>
                </div>
              </div>

              {/* Subtle Included Perks Line (if configured on tier) */}
              {includedPerks.length > 0 && (
                <div className="flex flex-wrap gap-1.5" style={{ marginTop: "11px" }}>
                  {includedPerks.map((perk, idx) => (
                    <span
                      key={idx}
                      style={{
                        backgroundColor: "#f4f4f6",
                        color: "#3f3f46",
                        fontSize: "9.5px",
                        fontWeight: 600,
                        padding: "3px 8px",
                        borderRadius: "999px",
                      }}
                    >
                      {perk}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* ─── TRUE DIE-CUT CONCAVE SEMICIRCULAR NOTCHES & TEAR PERFORATION ─── */}
          <HorizontalNotchBridge width={TICKET_WIDTH} topColor="#ffffff" bottomColor="#f7f7fa" />

          {/* ─── BOTTOM TEAR-OFF GATE SCAN STUB ─── */}
          <div
            style={{
              backgroundColor: "#f7f7fa",
              borderRadius: "0 0 18px 18px",
              padding: "6px 20px 18px 20px",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "14px",
            }}
          >
            <div style={{ flex: 1, minWidth: 0 }}>
              <div
                style={{
                  color: "#71717a",
                  fontSize: "8.5px",
                  fontWeight: 700,
                  letterSpacing: "0.12em",
                  textTransform: "uppercase",
                }}
              >
                {hasRealTicketId ? "TICKET ID · SCAN AT ENTRY" : "ENTRY PASS"}
              </div>
              <div
                style={{
                  color: hasRealTicketId ? "#09090b" : "#71717a",
                  fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                  fontSize: "11.5px",
                  fontWeight: 800,
                  letterSpacing: "0.04em",
                  marginTop: "3px",
                  wordBreak: "break-all",
                }}
              >
                {hasRealTicketId ? effectiveTicketId : "ISSUED ON PAYMENT"}
              </div>

              <div style={{ marginTop: "9px" }}>
                <TicketBarcode
                  value={hasRealTicketId ? effectiveTicketId : `${eventTitle}-${displayAttendee}`}
                  width={184}
                  height={28}
                />
              </div>

              <div
                style={{
                  color: "#a1a1aa",
                  fontSize: "8px",
                  fontWeight: 500,
                  marginTop: "6px",
                }}
              >
                Single entry · jneevents.bookontransapp.com
              </div>
            </div>

            {/* Clean QR code directly on ticket paper OR minimal locked preview */}
            {hasRealTicketId ? (
              <div
                className="shrink-0"
                style={{
                  backgroundColor: "#ffffff",
                  padding: "7px",
                  borderRadius: "10px",
                  border: "1px solid #e4e4e7",
                }}
              >
                <QRCodeSVG
                  value={effectiveTicketId}
                  size={88}
                  level="H"
                  includeMargin={false}
                  fgColor="#09090b"
                  bgColor="#ffffff"
                />
              </div>
            ) : (
              <div
                className="shrink-0 flex flex-col items-center justify-center text-center"
                style={{
                  width: "100px",
                  height: "100px",
                  borderRadius: "10px",
                  backgroundColor: "#ffffff",
                  border: "1.5px dashed #d4d4dc",
                  padding: "8px",
                }}
              >
                <Lock className="w-4 h-4 mb-1.5" style={{ color: "#71717a" }} />
                <span
                  style={{
                    color: "#27272a",
                    fontSize: "8.5px",
                    fontWeight: 800,
                    letterSpacing: "0.06em",
                    textTransform: "uppercase",
                  }}
                >
                  QR Code
                </span>
                <span
                  style={{
                    color: "#71717a",
                    fontSize: "7.5px",
                    fontWeight: 500,
                    marginTop: "2px",
                    lineHeight: 1.25,
                  }}
                >
                  Unlocks after payment
                </span>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Action buttons */}
      {showActions && (
        <div ref={actionsRef} className="w-full flex flex-col gap-2.5 mt-6 z-10">
          <button
            onClick={downloadImage}
            disabled={downloading}
            className="w-full py-3.5 rounded-2xl text-sm font-bold flex items-center justify-center gap-2 transition-all disabled:opacity-70 text-white bg-violet-600 hover:bg-violet-500 shadow-lg shadow-violet-600/25 cursor-pointer"
          >
            {downloading && downloadType === "image" ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin text-white" />
                <span>Saving Ticket Image...</span>
              </>
            ) : (
              <>
                <ImageIcon className="w-4 h-4" />
                <span>Save Ticket Image (PNG)</span>
              </>
            )}
          </button>

          <button
            onClick={downloadPDF}
            disabled={downloading}
            className="w-full py-3 rounded-2xl text-xs font-bold flex items-center justify-center gap-2 transition-all disabled:opacity-70 text-white/90 bg-white/10 hover:bg-white/15 border border-white/10 cursor-pointer"
          >
            {downloading && downloadType === "pdf" ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin text-white" />
                <span>Generating PDF...</span>
              </>
            ) : (
              <>
                <FileText className="w-3.5 h-3.5 text-violet-400" />
                <span>Download PDF Format</span>
              </>
            )}
          </button>

          <p className="text-[11px] text-white/40 text-center mt-1">
            Tip: You can also take a screenshot of this ticket to scan at the gate.
          </p>

          {showDone && onDone && (
            <button
              onClick={onDone}
              className="w-full py-2.5 rounded-2xl text-xs font-semibold text-white/60 hover:text-white transition-all bg-white/5 border border-white/10 hover:bg-white/10 cursor-pointer mt-1"
            >
              {t.ticketDone || "Done"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
