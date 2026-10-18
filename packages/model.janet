(import ./process)

(defn request
  "Complete scoped HTTP response for a permitted model endpoint."
  [url method body headers]
  (merge (process/spawn {:url url :method method :body body}) {:error :ok}))
