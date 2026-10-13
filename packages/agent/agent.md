# Agent

Calls the agent with its own configuration and grants, never the user's authority.

```janet
(when (dyn :library) (module/add-syspath (dyn :library)))
(import portable-agents/src/pa :as boundary)
(import portable-agents/src/protocol :as wire)

(defn call [bytes opaque]
  (def config (wire/json opaque true))
  (with-dyns [:pa/limits (wire/limits (config "limits"))]
    (def request (table ;(kvs (config "request"))))
    (put request "input" (wire/base64 bytes))
    (def result (boundary/run request (fn [&] nil)))
    (if (= "result" (result "type")) (wire/base64 (result "output") true)
      (error (result "message")))))
```
