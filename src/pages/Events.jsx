import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/lib/supabase";
import EventCard from "../components/events/EventCard";
import EventFilters from "../components/events/EventFilters";
import { Loader2 } from "lucide-react";
import { useAuth } from "@/lib/AuthContext";
import { useLang } from "@/lib/LanguageContext";
import SEO from "../components/common/SEO";
import { useSearchParams } from "react-router-dom";
import { getCachedEvents, saveCachedEvents } from "@/utils/eventsCache";
import { remainingSlots } from "@/utils/ticketCount";

export default function Events() {
  const [searchParams, setSearchParams] = useSearchParams();
  const urlSearch = (searchParams.get("search") || "").trim();

  const [activeFilters, setActiveFilters] = useState(() => ({
    type: "all",
    genre: "all",
    location: "all",
    search: urlSearch,
  }));

  useEffect(() => {
    setActiveFilters((prev) => (prev.search === urlSearch ? prev : { ...prev, search: urlSearch }));
  }, [urlSearch]);

  useEffect(() => {
    const current = (searchParams.get("search") || "").trim();
    if (activeFilters.search === current) return;

    const next = new URLSearchParams(searchParams);
    if (activeFilters.search) next.set("search", activeFilters.search);
    else next.delete("search");

    setSearchParams(next, { replace: true });
  }, [activeFilters.search, searchParams, setSearchParams]);

  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const { t } = useLang();

  const { data: events = [], isLoading } = useQuery({
    queryKey: ["events"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('jne_events')
        .select('*')
        .order('date', { ascending: true });
      if (error) throw error;
      saveCachedEvents(data);
      return data || [];
    },
    placeholderData: getCachedEvents,
  });

  const { data: bookings = [] } = useQuery({
    queryKey: ["event_slot_bookings"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('jne_bookings')
        .select('id, event_id, tier_label, status')
        .not('status', 'in', '("cancelled","failed")')
        .limit(2000);
      if (error) throw error;
      return data || [];
    },
  });

  const { data: categories = [] } = useQuery({
    queryKey: ["event_categories"],
    queryFn: async () => {
      const { data } = await supabase.from('jne_settings').select('value').eq('key', 'event_categories').single();
      const parsed = data?.value ? JSON.parse(data.value) : [];
      if (parsed.length > 0) {
        try {
          localStorage.setItem("jne_cached_categories", JSON.stringify(parsed));
        } catch (e) {}
      }
      return parsed;
    },
    placeholderData: () => {
      try {
        const saved = localStorage.getItem("jne_cached_categories");
        return saved ? JSON.parse(saved) : undefined;
      } catch (e) {
        return undefined;
      }
    },
  });

  // Get unique genres and cities from events
  const allGenres = ["all", ...new Set(events.map(e => e.genre).filter(Boolean))];
  const allCities = ["all", ...new Set(events.map(e => e.city).filter(Boolean))];

  const filtered = events.filter(e => {
    let matchesType = activeFilters.type === "all" || e.type === activeFilters.type;

    // Smart fallback detection for custom category IDs acting as movies/music
    if (!matchesType && activeFilters.type !== "all") {
      const cat = categories.find(c => c.id === e.type);
      const isMovieFilter = activeFilters.type === "movie_night";
      const isMusicFilter = activeFilters.type === "music";

      if (isMovieFilter && (cat?.label?.toLowerCase().includes("movie") || e.title?.toLowerCase().includes("movie"))) {
        matchesType = true;
      } else if (isMusicFilter && (cat?.label?.toLowerCase().includes("music") || e.title?.toLowerCase().includes("music"))) {
        matchesType = true;
      }
    }

    const matchesGenre = activeFilters.genre === "all" || e.genre === activeFilters.genre;
    const matchesCity = activeFilters.location === "all" || e.city === activeFilters.location;
    const matchesSearch = !activeFilters.search ||
      e.title.toLowerCase().includes(activeFilters.search.toLowerCase()) ||
      e.artist_or_movie?.toLowerCase().includes(activeFilters.search.toLowerCase());

    return matchesType && matchesGenre && matchesCity && matchesSearch;
  });

  const now = new Date();
  const upcoming = filtered
    .filter(e =>
      (e.status === "upcoming" || e.status === "ongoing" || e.status === "sold_out" || !e.status) &&
      (e.date ? new Date(e.date) >= now : true)
    )
    .sort((a, b) => new Date(a.date) - new Date(b.date));

  const past = events
    .filter(e =>
      (e.status === "completed" ||
      e.status === "cancelled" ||
      (e.date && new Date(e.date) < now))
    )
    .sort((a, b) => new Date(b.date) - new Date(a.date));

  // JSON-LD Structured Data for Events
  const structuredData = {
    "@context": "https://schema.org",
    "@type": "ItemList",
    "itemListElement": upcoming.map((event, index) => ({
      "@type": "ListItem",
      "position": index + 1,
      "item": {
        "@type": "Event",
        "name": event.title,
        "description": event.description || "Premium event by JNE Events",
        "startDate": event.date,
        "location": {
          "@type": "Place",
          "name": event.venue,
          "address": {
            "@type": "PostalAddress",
            "addressLocality": event.venue,
            "addressCountry": "CM"
          }
        },
        "image": event.image_url,
        "offers": {
          "@type": "Offer",
          "url": window.location.href,
          "price": event.ticket_tiers?.length ? Math.min(...event.ticket_tiers.map(t => Number(t.price) || 0)) : (Number(event.price) || 0),
          "priceCurrency": event.currency || "XAF",
          "availability":
            event.status === "sold_out" ||
            remainingSlots(bookings.filter(b => b.event_id === event.id), event.capacity || 50) === 0
              ? "https://schema.org/SoldOut"
              : "https://schema.org/InStock"
        },
        "performer": {
          "@type": "Person",
          "name": event.artist_or_movie || "JNE Team"
        }
      }
    }))
  };

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-12">
      <SEO
        title="Browse All Events"
        description="Find all upcoming JNE events in one place. Register for movie nights, exclusive gatherings, and live performances. Don't miss out on the next big night out."
        keywords={["event schedule", "ticket portal", "upcoming concerts", "film screenings", "cultural events", "entertainment tickets", "attendance registration"]}
      />
      <script type="application/ld+json">
        {JSON.stringify(structuredData)}
      </script>
      <div className="mb-10">
        <h1 className="text-3xl sm:text-4xl font-bold text-white mb-2">{t.eventsTitle}</h1>
        <p className="text-white/40">{t.eventsSubtitle}</p>
      </div>

      <EventFilters
        filters={activeFilters}
        onFilterChange={setActiveFilters}
        genres={allGenres}
        cities={allCities}
      />

      {isLoading ? (
        <div className="flex justify-center py-20">
          <Loader2 className="w-8 h-8 text-violet-400 animate-spin" />
        </div>
      ) : (
        <>
          {upcoming.length > 0 && (
            <div className="mt-8">
              <h2 className="text-sm font-medium text-white/30 uppercase tracking-wider mb-5">
                {t.upcomingLabel} · {upcoming.length} {upcoming.length !== 1 ? t.events_plural : t.event}
              </h2>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                {upcoming.map((event, i) => (
                  <EventCard key={event.id} event={event} index={i} />
                ))}
              </div>
            </div>
          )}

          {upcoming.length === 0 && (
            <div className="text-center py-20">
              <p className="text-white/30 text-lg">{t.noEvents}</p>
            </div>
          )}
        </>
      )}

    </div>
  );
}
