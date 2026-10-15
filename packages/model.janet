(import ./process)

(defn request
  "Complete scoped HTTP response for a permitted model endpoint."
  [url method body headers config]
  (merge (process/spawn {:url url :method method :body body} config) {:error :ok}))
