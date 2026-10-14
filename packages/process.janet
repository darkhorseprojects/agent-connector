(import portable-agents/src/protocol :as wire)
(import spork/json :as json)

(defn spawn [value config &opt send]
  (def child (os/spawn (config :command) :pd {:in :pipe :out :pipe :err stderr}))
  (def exited (ev/chan))
  (ev/spawn (defer (ev/chan-close exited) (os/proc-wait child)))
  (def reader (wire/reader (child :out)))
  (defer (do (ev/close (child :in)) (ev/close (child :out)))
    (with-dyns [:pa/limits (merge (dyn :pa/limits) {"frameBytes" (min ((dyn :pa/limits) "frameBytes") (config :maximumBytes))})]
      (ev/with-deadline (/ (config :timeoutMs) 1000)
      (wire/send (child :in) {"scope" (config :scope) "input" (wire/json (json/encode value) true)})
      (ev/close (child :in))
      (var result nil)
      (var terminal false)
      (var frame nil)
      (while (set frame (wire/receive reader))
        (assert (not terminal) "capability sent trailing output")
        (cond
          (has-key? frame "chunk") (do
            (wire/record frame ["chunk"] [])
            (assert send "unexpected capability stream")
            (send (wire/base64 (frame "chunk") true)))
          (has-key? frame "value") (do
            (wire/record frame ["value"] [])
            (set terminal true)
            (set result (json/decode (wire/json (frame "value")) true true)))
          (has-key? frame "error") (do
            (wire/record frame ["error"] [])
            (error (frame "error")))
          (error "invalid capability output")))
      (ev/take exited)
      (assert (and terminal (= 0 (child :return-code))) "capability failed; effects may have happened")
      result))))
