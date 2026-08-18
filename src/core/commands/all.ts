/**
 * Side-effect imports that populate the command registry.
 *
 * Each module calls `register()` at load time, so importing this file once is
 * what makes every command reachable. Anything added later must be listed here.
 */
import './registration.ts';
import './cap.ts';
import './sasl.ts';
import './channel.ts';
import './mode.ts';
import './messaging.ts';
import './query.ts';
