import { useState, useRef, useEffect } from "react";
import { format } from "date-fns";
import { X, Download, Share2, Ticket, CheckCircle, Copy, Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import html2canvas from "html2canvas";
import { supabase } from "@/lib/supabase";
import { QRCodeSVG } from "qrcode.react";
import { appParams } from "@/lib/app-params";
import { isSoldOut, remainingSlots, tierSlotCount } from "@/utils/ticketCount";
import { loadCroppedPosterDataUrl } from "@/utils/ticketImageHelper";
import Barcode from "./Barcode";
import { useQuery, useQueryClient } from "@tanstack/react-query";

// True SVG vertical die-cut concave top & bottom semicircular cutouts + tear perforation
function VerticalNotchBridge({ height = 460, leftColor = "#ffffff", rightColor = "#f7f7fa" }) {
  const w = 28;
  const r = 13;
  const mid = w / 2;

  return (
    <svg
      width={w}
      height={height}
      viewBox={`0 0 ${w} ${height}`}
      xmlns="http://www.w3.org/2000/svg"
      style={{ display: "block", width: `${w}px`, height: `${height}px`, flexShrink: 0, marginLeft: "-1px", marginRight: "-1px" }}
    >
      {/* Left half with concave top & bottom semicircular cutouts */}
      <path
        d={`M 0 0 L ${mid - r} 0 A ${r} ${r} 0 0 0 ${mid} ${r} L ${mid} ${height - r} A ${r} ${r} 0 0 0 ${mid - r} ${height} L 0 ${height} Z`}
        fill={leftColor}
      />
      {/* Right half with concave top & bottom semicircular cutouts */}
      <path
        d={`M ${mid} ${r} A ${r} ${r} 0 0 0 ${mid + r} 0 L ${w} 0 L ${w} ${height} L ${mid + r} ${height} A ${r} ${r} 0 0 0 ${mid} ${height - r} Z`}
        fill={rightColor}
      />
      {/* Fine vertical tear-off perforation line */}
      <line
        x1={mid}
        y1={r + 8}
        x2={mid}
        y2={height - r - 8}
        stroke="#d4d4dc"
        strokeWidth="1.5"
        strokeDasharray="6 5"
      />
    </svg>
  );
}

export default function TicketGenerator({ event, events = [], onClose, onSaved }) {
  const queryClient = useQueryClient();
  const ticketRef = useRef(null);
  const wrapperRef = useRef(null);

  // If event is not provided directly, select from events list, preferring upcoming events
  const defaultEventId = event?.id ||
    events.find(e => e.status === "upcoming" || new Date(e.date) >= new Date())?.id ||
    events[0]?.id || "";
  const [selectedEventId, setSelectedEventId] = useState(defaultEventId);
  const currentEvent = event || events.find(e => e.id === selectedEventId) || events[0] || {};

  const [attendeeName, setAttendeeName] = useState("Guest");
  const [attendeePhone, setAttendeePhone] = useState("");
  const [paymentMethod, setPaymentMethod] = useState("MANUAL_CASH");
  const [copiedLink, setCopiedLink] = useState(false);

  const tiers = currentEvent.ticket_tiers?.length
    ? currentEvent.ticket_tiers
    : [{ label: "Standard", price: currentEvent.price || 0 }];
  const [selectedTier, setSelectedTier] = useState(tiers[0]?.label || "Standard");
  const [downloading, setDownloading] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [croppedPoster, setCroppedPoster] = useState(null);

  useEffect(() => {
    let cancelled = false;
    if (!currentEvent?.image_url) {
      setCroppedPoster(null);
      return;
    }
    loadCroppedPosterDataUrl(currentEvent.image_url, 288, 460).then((thumbUrl) => {
      if (!cancelled) setCroppedPoster(thumbUrl);
    });
    return () => {
      cancelled = true;
    };
  }, [currentEvent?.image_url]);

  // Sync tier when currentEvent changes
  useEffect(() => {
    if (tiers.length > 0 && !tiers.some(t => t.label === selectedTier)) {
      setSelectedTier(tiers[0].label);
    }
  }, [currentEvent.id]);

  const tier = tiers.find(t => t.label === selectedTier) || tiers[0] || { label: "Standard", price: 0 };
  const [ticketId] = useState(() => `JNE-${currentEvent.id?.slice(-5).toUpperCase() || "00001"}-${Date.now().toString(36).toUpperCase().slice(-4)}`);

  const { data: allBookings = [] } = useQuery({
    queryKey: ["bookings"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('jne_bookings')
        .select('*')
        .order('created_date', { ascending: false })
        .limit(200);
      if (error) throw error;
      return data || [];
    },
  });

  const eventBookings = allBookings.filter(b => b.event_id === currentEvent.id);
  const soldOut = isSoldOut(eventBookings, currentEvent.capacity || 50);
  const remaining = remainingSlots(eventBookings, currentEvent.capacity || 50);
  const slotsNeeded = tierSlotCount(tier.label);

  // ─── Download: temporarily show ticket at native size, capture, restore ───
  const captureTicket = async () => {
    const el = ticketRef.current;
    if (!el) return null;

    if (currentEvent?.image_url && !croppedPoster) {
      const thumbUrl = await loadCroppedPosterDataUrl(currentEvent.image_url, 288, 460);
      if (thumbUrl) setCroppedPoster(thumbUrl);
    }

    // Save current styles
    const savedTransform = el.style.transform;
    const savedFilter = el.style.filter;

    // Temporarily render at full 1080x460 native size with clean transparent SVG cutouts
    el.style.transform = "none";
    el.style.filter = "none";

    // Wait for the browser to FULLY reflow + repaint at the new size
    await new Promise(r => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          setTimeout(r, 300);
        });
      });
    });

    try {
      const canvas = await html2canvas(el, {
        backgroundColor: null, // transparent die-cut corners & semicircular notches
        scale: 2, // 2160x920 ultra-sharp 2K PNG export
        useCORS: true,
        allowTaint: false,
        logging: false,
        width: 1080,
        height: 460,
        scrollX: 0,
        scrollY: 0,
        x: 0,
        y: 0,
      });
      return canvas;
    } finally {
      // Restore
      el.style.transform = savedTransform;
      el.style.filter = savedFilter;
    }
  };

  const handleDownload = async (e) => {
    e?.preventDefault();
    e?.stopPropagation();
    setDownloading(true);
    try {
      const canvas = await captureTicket();
      if (!canvas) return;
      canvas.toBlob((blob) => {
        if (!blob) return;
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.download = `JNE-Ticket-${(currentEvent.title || "ticket").replace(/\s+/g, "-")}.png`;
        link.href = url;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        setTimeout(() => URL.revokeObjectURL(url), 2000);
      }, "image/png");
    } catch (err) {
      console.error("Download failed:", err);
    } finally {
      setDownloading(false);
    }
  };

  const handleCopyLink = (e) => {
    e?.preventDefault();
    e?.stopPropagation();
    const cleanPhone = attendeePhone.replace(/\D/g, "");
    const ticketUrl = cleanPhone 
      ? `${window.location.origin}/tickets?phone=${cleanPhone}` 
      : `${window.location.origin}/scanticket?id=${ticketId}`;
    navigator.clipboard.writeText(ticketUrl);
    setCopiedLink(true);
    setTimeout(() => setCopiedLink(false), 2500);
  };

  const handleShare = async (e) => {
    e?.preventDefault();
    e?.stopPropagation();
    const timeStr = currentEvent.date ? format(new Date(currentEvent.date), "h:mm a") : "";
    const cleanPhone = attendeePhone.replace(/\D/g, "");
    const ticketUrl = cleanPhone 
      ? `${window.location.origin}/tickets?phone=${cleanPhone}` 
      : `${window.location.origin}/scanticket?id=${ticketId}`;
    const message = `Hi ${attendeeName}! Here is your confirmed ticket for ${currentEvent.title} on ${currentEvent.date ? format(new Date(currentEvent.date), "EEE, MMM d") : "TBA"}${timeStr ? ` at ${timeStr}` : ""}. Tier: ${tier.label}. Ticket ID: ${ticketId}. View ticket: ${ticketUrl} 🎟️`;

    try {
      const canvas = await captureTicket();
      if (canvas && navigator.share && navigator.canShare) {
        canvas.toBlob(async (blob) => {
          try {
            const file = new File([blob], "ticket.png", { type: "image/png" });
            if (navigator.canShare({ files: [file] })) {
              await navigator.share({ files: [file], title: `JNE Nightouts – ${currentEvent.title}`, text: message });
              return;
            }
          } catch (shareErr) {
            console.log("File share skipped, falling back to text/link", shareErr);
          }
          // Fallback to text share
          window.open(`https://wa.me/${cleanPhone || (currentEvent.whatsapp_number || "").replace(/\D/g, "")}?text=${encodeURIComponent(message)}`, "_blank");
        });
      } else {
        window.open(`https://wa.me/${cleanPhone || (currentEvent.whatsapp_number || "").replace(/\D/g, "")}?text=${encodeURIComponent(message)}`, "_blank");
      }
    } catch (err) {
      console.error("Share error:", err);
      window.open(`https://wa.me/${cleanPhone || (currentEvent.whatsapp_number || "").replace(/\D/g, "")}?text=${encodeURIComponent(message)}`, "_blank");
    }
  };

  const handleSaveBooking = async (e) => {
    e?.preventDefault();
    e?.stopPropagation();
    setSaving(true);
    const cleanPhone = attendeePhone.replace(/\D/g, "");
    const { error } = await supabase
      .from('jne_bookings')
      .insert([{
        ticket_id: ticketId,
        event_id: currentEvent.id,
        event_title: currentEvent.title,
        attendee_name: attendeeName.trim() || "Guest",
        phone: cleanPhone || null,
        payment_method: paymentMethod,
        tier_label: tier.label,
        tier_price: tier.price || 0,
        currency: currentEvent.currency || "XAF",
        status: "confirmed",
        failure_reason: null,
      }]);

    if (error) {
      console.error("Booking save failed:", error);
      alert("Failed to save booking: " + error.message);
    } else {
      setSaved(true);
      queryClient.invalidateQueries({ queryKey: ["bookings"] });
      queryClient.invalidateQueries({ queryKey: ["booking-stats"] });
      if (onSaved) onSaved();
    }
    setSaving(false);
  };

  // ─── Scale the ticket preview to fit inside the wrapper ───
  useEffect(() => {
    const update = () => {
      if (!wrapperRef.current || !ticketRef.current) return;
      const scale = wrapperRef.current.offsetWidth / 1080;
      ticketRef.current.style.transform = `scale(${scale})`;
      wrapperRef.current.style.height = `${Math.ceil(460 * scale) + 4}px`;
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  return (
    <div 
      className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="bg-[#111118] border border-white/10 rounded-2xl w-full max-w-4xl overflow-hidden max-h-[95vh] overflow-y-auto shadow-2xl"
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between p-5 border-b border-white/10">
          <div className="flex items-center gap-2 text-white font-semibold">
            <Ticket className="w-5 h-5 text-violet-400" />
            <span>Manual Ticket Generator</span>
          </div>
          <button 
            type="button" 
            onClick={onClose} 
            className="text-white/40 hover:text-white transition-colors p-1.5 rounded-lg hover:bg-white/5"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Controls grid */}
        <div className="p-5 grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-4 border-b border-white/10">
          {/* Event selector if events array provided */}
          {events.length > 1 && (
            <div className="space-y-1.5 sm:col-span-2">
              <Label className="text-white/60 text-xs font-semibold uppercase tracking-wider">Event</Label>
              <Select value={selectedEventId} onValueChange={setSelectedEventId}>
                <SelectTrigger className="bg-white/5 border-white/10 text-white">
                  <SelectValue placeholder="Select Event" />
                </SelectTrigger>
                <SelectContent className="bg-[#14141c] border-white/10 text-white">
                  {events.map(ev => (
                    <SelectItem key={ev.id} value={ev.id}>
                      {ev.title} ({ev.date ? format(new Date(ev.date), "EEE, MMM d, yyyy") : "TBA"})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}

          <div className="space-y-1.5">
            <Label className="text-white/60 text-xs font-semibold uppercase tracking-wider">Attendee Name</Label>
            <Input
              value={attendeeName}
              onChange={e => { setAttendeeName(e.target.value); setSaved(false); }}
              placeholder="e.g. Massene Noelle"
              className="bg-white/5 border-white/10 text-white placeholder:text-white/30"
            />
          </div>

          <div className="space-y-1.5">
            <Label className="text-white/60 text-xs font-semibold uppercase tracking-wider">Phone Number</Label>
            <Input
              value={attendeePhone}
              onChange={e => { setAttendeePhone(e.target.value); setSaved(false); }}
              placeholder="6XX XXX XXX"
              className="bg-white/5 border-white/10 text-white placeholder:text-white/30"
            />
          </div>

          <div className="space-y-1.5">
            <Label className="text-white/60 text-xs font-semibold uppercase tracking-wider">Ticket Tier</Label>
            <Select value={selectedTier} onValueChange={v => { setSelectedTier(v); setSaved(false); }}>
              <SelectTrigger className="bg-white/5 border-white/10 text-white">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="bg-[#14141c] border-white/10 text-white">
                {tiers.map(t => (
                  <SelectItem key={t.label} value={t.label}>
                    {t.label} — {t.price?.toLocaleString()} {currentEvent.currency || "XAF"}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1.5">
            <Label className="text-white/60 text-xs font-semibold uppercase tracking-wider">Payment Method</Label>
            <Select value={paymentMethod} onValueChange={v => { setPaymentMethod(v); setSaved(false); }}>
              <SelectTrigger className="bg-white/5 border-white/10 text-white">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="bg-[#14141c] border-white/10 text-white">
                <SelectItem value="MANUAL_CASH">Manual (Cash)</SelectItem>
                <SelectItem value="CM_ORANGE">Orange Money (Verified)</SelectItem>
                <SelectItem value="CM_MTNMOMO">MTN MoMo (Verified)</SelectItem>
                <SelectItem value="COMPLIMENTARY">Complimentary / Free</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>

        {/* Action Buttons Row */}
        <div className="px-5 py-3.5 bg-white/[0.02] border-b border-white/10 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            {(soldOut || slotsNeeded > remaining) && !saved ? (
              <span className="px-3 py-1.5 rounded-lg bg-red-500/15 border border-red-500/30 text-red-300 text-xs font-medium">
                🎉 Sold Out ({remaining} slots left)
              </span>
            ) : (
              <span className="text-xs text-white/40">
                {remaining} slot{remaining !== 1 ? "s" : ""} left · uses {slotsNeeded}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              onClick={handleSaveBooking}
              disabled={saving || saved}
              className={saved ? "bg-emerald-600 text-white" : "bg-violet-600 hover:bg-violet-500 text-white"}
            >
              <CheckCircle className="w-4 h-4 mr-1.5" />
              {saved ? "Booking Saved & Confirmed!" : saving ? "Saving..." : "Confirm & Save Booking"}
            </Button>

            <Button 
              type="button"
              onClick={handleDownload} 
              disabled={downloading} 
              variant="outline" 
              className="border-white/10 text-white hover:bg-white/10"
            >
              <Download className="w-4 h-4 mr-1.5" />
              {downloading ? "Generating..." : "Download PNG"}
            </Button>

            <Button 
              type="button"
              onClick={handleCopyLink} 
              variant="outline" 
              className="border-white/10 text-white hover:bg-white/10"
            >
              {copiedLink ? <Check className="w-4 h-4 mr-1.5 text-emerald-400" /> : <Copy className="w-4 h-4 mr-1.5" />}
              {copiedLink ? "Link Copied!" : "Copy Link"}
            </Button>

            <Button 
              type="button"
              onClick={handleShare} 
              variant="outline" 
              className="border-white/10 text-white hover:bg-white/10"
            >
              <Share2 className="w-4 h-4 mr-1.5" />
              WhatsApp
            </Button>
          </div>
        </div>

        {/* ── Ticket Preview ── */}
        <div className="p-6 flex items-center justify-center bg-[#0a0a0f]">
          <div ref={wrapperRef} style={{ width: "100%", maxWidth: "740px", position: "relative" }}>

            {/* Crisp white physical concert/cinema pass + true SVG concave cutouts — 1080x460 native */}
            <div
              ref={ticketRef}
              style={{
                width: "1080px",
                height: "460px",
                transformOrigin: "top left",
                display: "flex",
                flexDirection: "row",
                backgroundColor: "transparent",
                fontFamily: "system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, sans-serif",
                position: "relative",
                filter: "drop-shadow(0 24px 48px rgba(0, 0, 0, 0.55))",
              }}
            >
              {/* ─── Left: Full-Bleed Poster + Crisp White Ticket Body ─── */}
              <div
                style={{
                  flex: 1,
                  display: "flex",
                  flexDirection: "row",
                  backgroundColor: "#ffffff",
                  borderRadius: "20px 0 0 20px",
                  overflow: "hidden",
                }}
              >
                {/* Full-bleed vertical event poster panel */}
                <div
                  style={{
                    width: "288px",
                    height: "460px",
                    flexShrink: 0,
                    position: "relative",
                    backgroundColor: "#181825",
                    overflow: "hidden",
                  }}
                >
                  {croppedPoster ? (
                    <img src={croppedPoster} alt="" style={{ width: "288px", height: "460px", display: "block" }} />
                  ) : currentEvent.image_url ? (
                    <div
                      style={{
                        position: "absolute",
                        inset: 0,
                        backgroundImage: `url("${currentEvent.image_url}")`,
                        backgroundSize: "cover",
                        backgroundPosition: "center",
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
                  <div
                    style={{
                      position: "absolute",
                      inset: 0,
                      background: "linear-gradient(180deg, rgba(9,9,14,0.5) 0%, rgba(9,9,14,0) 40%, rgba(9,9,14,0.55) 100%)",
                    }}
                  />
                  {/* Brand pill top-left */}
                  <div
                    style={{
                      position: "absolute",
                      top: "18px",
                      left: "18px",
                      display: "flex",
                      alignItems: "center",
                      gap: "7px",
                      backgroundColor: "rgba(9, 9, 14, 0.8)",
                      color: "#ffffff",
                      padding: "6px 13px",
                      borderRadius: "999px",
                      fontSize: "11px",
                      fontWeight: 800,
                      letterSpacing: "2px",
                      textTransform: "uppercase",
                    }}
                  >
                    <span style={{ width: "7px", height: "7px", borderRadius: "50%", backgroundColor: "#8b5cf6", display: "inline-block" }} />
                    JNE EVENTS
                  </div>
                  {/* ADMIT pill bottom-left */}
                  <div
                    style={{
                      position: "absolute",
                      bottom: "18px",
                      left: "18px",
                      backgroundColor: "#ffffff",
                      color: "#09090b",
                      padding: "6px 14px",
                      borderRadius: "999px",
                      fontSize: "11px",
                      fontWeight: 900,
                      letterSpacing: "1.8px",
                      textTransform: "uppercase",
                    }}
                  >
                    ADMIT {slotsNeeded}
                  </div>
                </div>

                {/* Open Editorial White Cardstock Details (No nested boxes) */}
                <div
                  style={{
                    flex: 1,
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "space-between",
                    padding: "28px 32px",
                    boxSizing: "border-box",
                    minWidth: 0,
                    backgroundColor: "#ffffff",
                  }}
                >
                  <div>
                    {/* Eyebrow row */}
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", marginBottom: "6px" }}>
                      <span
                        style={{
                          color: "#6d28d9",
                          fontSize: "12px",
                          fontWeight: 800,
                          letterSpacing: "2px",
                          textTransform: "uppercase",
                        }}
                      >
                        {tier.label}
                      </span>
                      <span
                        style={{
                          color: "#059669",
                          fontSize: "11px",
                          fontWeight: 800,
                          letterSpacing: "1.6px",
                          textTransform: "uppercase",
                        }}
                      >
                        ● CONFIRMED
                      </span>
                    </div>

                    {/* Event Title */}
                    <div
                      style={{
                        color: "#09090b",
                        fontWeight: 800,
                        fontSize: "30px",
                        lineHeight: 1.14,
                        letterSpacing: "-0.025em",
                      }}
                    >
                      {currentEvent.title || "Special Event"}
                    </div>

                    {currentEvent.artist_or_movie && (
                      <div style={{ color: "#52525b", fontSize: "15px", fontWeight: 500, marginTop: "4px" }}>
                        {currentEvent.artist_or_movie}
                      </div>
                    )}
                  </div>

                  {/* Clean Hairline Divider */}
                  <div style={{ height: "1px", backgroundColor: "#e4e4e7", margin: "14px 0" }} />

                  {/* Open Boarding-Pass Spec Grid */}
                  <div style={{ display: "grid", gridTemplateColumns: "1.35fr 0.85fr", gap: "16px 20px" }}>
                    <div>
                      <div style={{ color: "#71717a", fontSize: "10px", fontWeight: 700, letterSpacing: "1.8px", textTransform: "uppercase" }}>DATE</div>
                      <div style={{ color: "#09090b", fontSize: "16px", fontWeight: 700, marginTop: "3px" }}>
                        {currentEvent.date ? format(new Date(currentEvent.date), "EEE, d MMM yyyy") : "TBA"}
                      </div>
                    </div>
                    <div>
                      <div style={{ color: "#71717a", fontSize: "10px", fontWeight: 700, letterSpacing: "1.8px", textTransform: "uppercase" }}>TIME</div>
                      <div style={{ color: "#09090b", fontSize: "16px", fontWeight: 700, marginTop: "3px" }}>
                        {currentEvent.date ? format(new Date(currentEvent.date), "HH:mm") : "TBA"}
                      </div>
                    </div>
                    <div style={{ gridColumn: "1 / -1" }}>
                      <div style={{ color: "#71717a", fontSize: "10px", fontWeight: 700, letterSpacing: "1.8px", textTransform: "uppercase" }}>VENUE</div>
                      <div style={{ color: "#09090b", fontSize: "15px", fontWeight: 600, marginTop: "3px" }}>
                        {[currentEvent.venue, currentEvent.city].filter(Boolean).join(" · ") || "TBA"}
                      </div>
                    </div>
                    <div>
                      <div style={{ color: "#71717a", fontSize: "10px", fontWeight: 700, letterSpacing: "1.8px", textTransform: "uppercase" }}>TICKET HOLDER</div>
                      <div style={{ color: "#09090b", fontWeight: 700, fontSize: "18px", marginTop: "3px", lineHeight: 1.2 }}>
                        {attendeeName || "Guest"}
                      </div>
                    </div>
                    <div>
                      <div style={{ color: "#71717a", fontSize: "10px", fontWeight: 700, letterSpacing: "1.8px", textTransform: "uppercase" }}>
                        {paymentMethod === "COMPLIMENTARY" ? "TYPE" : "PRICE"}
                      </div>
                      <div style={{ color: "#09090b", fontSize: "16px", fontWeight: 800, marginTop: "3px" }}>
                        {paymentMethod === "COMPLIMENTARY" || !tier.price
                          ? "FREE"
                          : `${tier.price.toLocaleString()} ${currentEvent.currency || "XAF"}`}
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {/* ─── Center: True SVG Die-Cut Top & Bottom Semicircular Cutouts + Tear Line ─── */}
              <VerticalNotchBridge height={460} leftColor="#ffffff" rightColor="#f7f7fa" />

              {/* ─── Right: Clean Gate-Scan Tear-Off Stub ─── */}
              <div
                style={{
                  width: "252px",
                  flexShrink: 0,
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  justifyContent: "space-between",
                  padding: "28px 22px 26px",
                  boxSizing: "border-box",
                  backgroundColor: "#f7f7fa",
                  borderRadius: "0 20px 20px 0",
                }}
              >
                <div style={{ textAlign: "center" }}>
                  <div style={{ color: "#71717a", fontSize: "10px", fontWeight: 800, letterSpacing: "2px", textTransform: "uppercase" }}>
                    SCAN AT ENTRY
                  </div>
                  <div style={{ color: "#a1a1aa", fontSize: "10px", fontWeight: 500, marginTop: "3px" }}>
                    Valid for single admission
                  </div>
                </div>

                <div
                  style={{
                    backgroundColor: "#ffffff",
                    padding: "11px",
                    borderRadius: "14px",
                    border: "1px solid #e4e4e7",
                  }}
                >
                  <QRCodeSVG
                    value={`${appParams.appBaseUrl || window.location.origin}/ScanTicket?id=${ticketId}`}
                    size={146}
                    level="H"
                    fgColor="#09090b"
                    bgColor="#ffffff"
                  />
                </div>

                <div style={{ width: "100%", display: "flex", flexDirection: "column", alignItems: "center", gap: "8px" }}>
                  <div
                    style={{
                      color: "#09090b",
                      fontSize: "12.5px",
                      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                      fontWeight: 800,
                      letterSpacing: "0.8px",
                      textAlign: "center",
                      wordBreak: "break-all",
                    }}
                  >
                    {ticketId}
                  </div>
                  <Barcode value={ticketId} width={186} height={26} color="#111118" showText={false} />
                </div>
              </div>
            </div>

          </div>
        </div>
      </div>
    </div>
  );
}