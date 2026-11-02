(import connector/tinyfish :as host)

(defn search
  "(tinyfish/search request) searches with TinyFish. Supply :query; optional :purpose, :location, :language, :include_domains, :exclude_domains, :recency_minutes, :after_date, :before_date, :domain_type, :pub_year_min, :pub_year_max and :page. Returns TinyFish's JSON response."
  [request]
  (host/search request))

(defn fetch
  "(tinyfish/fetch request) retrieves up to ten URLs. Supply :urls; optional :purpose, :format, :links, :image_links, :iframe_links, :ttl and :per_url_timeout_ms. Returns TinyFish's JSON response; inspect both :results and :errors. This does not expose browser control."
  [request]
  (host/fetch request))
