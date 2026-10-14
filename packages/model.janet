(import ./process)

(defn request [url method body headers send config]
  (def result (process/spawn {:url url :method method :body body} config send))
  {:status (result :status) :error :ok})
