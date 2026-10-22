(import portable-agents/src/protocol :as wire)

(defn spawn [value]
  (def config (dyn :capability/config))
  (def child (os/spawn (config :command) :pd {:in :pipe :out :pipe :err stderr}))
  (def exited (ev/chan))
  (ev/go (fn [] (os/proc-wait child)) nil exited)
  (def reader (wire/reader (child :out)))
  (defer (do (ev/close (child :in)) (ev/close (child :out)))
    (with-dyns [:pa/limits (merge (dyn :pa/limits)
                                  {"frameBytes" (min ((dyn :pa/limits) "frameBytes") (config :maximumBytes))})]
      (ev/with-deadline (/ (config :timeoutMs) 1000)
        (wire/send (child :in) {:scope (config :scope) :input value})
        (ev/close (child :in))
        (def frame (wire/receive reader))
        (assert frame "capability closed without an outcome")
        (when (has-key? frame "error") (error (frame "error")))
        (assert (has-key? frame "value") "capability sent no value")
        (assert (not (wire/receive reader)) "capability sent trailing output")
        (ev/take exited)
        (assert (= 0 (child :return-code)) "capability failed; effects may have happened")
        (postwalk (fn [value]
                    (cond (= value :null) nil (dictionary? value) (tabseq [[key item] :in (pairs value)] (keyword key) item) value))
                  (frame "value"))))))
