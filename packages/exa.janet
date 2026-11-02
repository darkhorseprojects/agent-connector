(import connector/exa :as host)

(defn search
  "(exa/search request) searches with Exa. Supply :query; optional :type (auto or deep), :numResults, :includeDomains, :excludeDomains, :startPublishedDate, :endPublishedDate and :contents. Contents accepts :text, :highlights and :maxAgeHours; defaults to highlights. Returns Exa's JSON response."
  [request]
  (host/search request))

(defn fetch
  "(exa/fetch request) retrieves page contents through Exa. Supply :urls; optional :text, :highlights and :maxAgeHours. Text defaults to true; use {:maxCharacters n} to bound each page. Returns Exa's JSON response, including per-page statuses."
  [request]
  (host/fetch request))
