# Discord

`discord` is an authenticated, scoped Import. Send a JSON request to its `call` member; responses are JSON bytes.
`document` describes the request types. Message IDs are strings. Files contain canonical Base64 bytes.

```janet
(assert (dyn :library) "supply the installed Janet library dependency")
(module/add-syspath (dyn :library))
(import spork/json :as json)
(import jurl :as http)

(defn document [bytes opaque]
  (assert (= "" bytes) "document takes empty input")
  `JSON requests: {"type":"context"}; {"type":"listMessages","limit":20,"before":"id"}; {"type":"getMessage","message":"id"}; {"type":"createMessage","content":"text","files":[{"name":"file","data":"BASE64","contentType":"text/plain"}]}; {"type":"editMessage","message":"id","content":"text"}; {"type":"deleteMessage","message":"id"}; {"type":"addReaction","message":"id","emoji":"emoji"}; {"type":"removeReaction","message":"id","emoji":"emoji"}. Listing defaults to 20, maximum 50, with 300-character previews. Get the original with getMessage. Only messages created under this request grant may be edited/deleted. The channel and caller are supplied by Connector, not by the request.`)

(defn call [bytes opaque]
  (def config (json/decode opaque true true))
  (assert (<= (length bytes) (config :maximumBytes)) "Discord request byte ceiling")
  (def value (json/decode bytes true true))
  (assert (dictionary? value) "Discord request must be an object")
  (def output @"")
  (def response (http/request
    {:url (string (config :origin) "/v1/request") :method :post :body bytes
     :headers {:authorization (string "Bearer " (config :token)) :content-type "application/json"}
     :options {:protocols "http,https" :followlocation false :timeout-ms (config :timeoutMs)}
     :stream (fn [chunk]
       (assert (<= (+ (length output) (length chunk)) (config :maximumBytes)) "Discord response byte ceiling")
       (buffer/push-string output chunk))}))
  (assert (= :ok (response :error)) "Discord transfer failed; the operation may have happened")
  (assert (= 200 (response :status)) (string output))
  (json/decode output)
  (string output))
```
