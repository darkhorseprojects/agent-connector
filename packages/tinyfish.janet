(import connector/tinyfish :as host)

(defn search
  "(tinyfish/search request) returns TinyFish JSON. Required :query. Optional :purpose, :location, :language, :include_domains, :exclude_domains, :recency_minutes, :after_date, :before_date, :domain_type, :pub_year_min, :pub_year_max, :page. Domain filters are strings; dates are YYYY-MM-DD."
  [request]
  (host/search request))

(defn fetch
  "(tinyfish/fetch request) retrieves up to ten :urls. Optional :purpose, :format, :links, :image_links, :iframe_links, :ttl, :per_url_timeout_ms. Inspect both :results and :errors in the returned JSON. No browser control."
  [request]
  (host/fetch request))
