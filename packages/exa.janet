(import connector/exa :as host)

(defn search
  "Returns Exa JSON. Required :query. Optional :type (auto/deep), :numResults, :includeDomains, :excludeDomains, :startPublishedDate, :endPublishedDate, :contents. Dates are ISO timestamps. Contents accepts :text, :highlights, :maxAgeHours; defaults to highlights."
  [request]
  (host/search request))

(defn fetch
  "Returns Exa page JSON and statuses. Required :urls. Optional :text (default true), :highlights, :maxAgeHours. Use :text {:maxCharacters n} to bound each page."
  [request]
  (host/fetch request))
