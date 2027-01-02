// SPDX-License-Identifier: GPL-3.0-only
// Deterministic Electrical Rules Check (ERC) for BoardLab schematics.
// Verifies output conflicts (TX<->TX), undriven inputs (RX<->RX), missing power,
// symbol-to-footprint & part-to-symbol pin-map integrity, voltage domain compatibility
// (both over-voltage and power-to-GND shorts), multi-net pin shorts, and unconnected pins.

import { issueSeverity } from '../doc/explain.js';
import { getFootprint, getPart, getSymbol } from './library.js';

export const UNSUPPORTED_ERC_RULES = Object.freeze([
  'SPICE analog / transient simulation (rise time, signal ringing, decoupling impedance)',
  'USB 2.0 differential impedance (90 ohm) and pair length-matching verification',
  '2.4 GHz RF antenna tuning, matching network S-parameters, and regulatory EMC/FCC/CE compliance',
  'Thermal dissipation, LDO power-loss derating, and copper current-carrying capacity',
  'Automatic cross-check against latest manufacturer PDF datasheet pinout revisions',
]);

/**
 * Computes schematic canvas coordinates (grid units) for a given symbol pin so ERC issues
 * can be ringed and focused directly in the 2D Schematic viewer.
 */
export function pinSchematicPosition(symInstance, pin) {
  const def = getSymbol(symInstance.symbol_id);
  const w = def?.width ?? 10;
  const h = def?.height ?? 8;
  const x = Number(symInstance.x) || 0;
  const y = Number(symInstance.y) || 0;
  if (pin.side === 'left') return [x - 2, y + pin.offset];
  if (pin.side === 'right') return [x + w + 2, y + pin.offset];
  if (pin.side === 'top') return [x + pin.offset, y - 2];
  return [x + pin.offset, y + h + 2];
}

function parsePinRef(refStr) {
  const s = String(refStr || '').trim();
  const dot = s.lastIndexOf('.');
  if (dot <= 0 || dot === s.length - 1) return null;
  return { ref: s.slice(0, dot), pin: s.slice(dot + 1) };
}

/**
 * Runs deterministic ERC over a BoardLab project's schematic and bound footprints.
 * @param {object} project
 */
export function runErc(project) {
  if (!project || !project.schematic) {
    return {
      passed: false,
      error_count: 1,
      warning_count: 0,
      checked_symbols: 0,
      checked_nets: 0,
      issues: [
        {
          id: 'erc-1',
          severity: 'error',
          code: 'empty_schematic',
          rule: 'Schematic completeness',
          title: 'No schematic loaded',
          message: 'Project has no schematic symbols or nets yet.',
          suggestion: 'Add symbols and wire pins before running ERC.',
          net: null,
          refs: [],
          pins: [],
          location: [20, 20],
        },
      ],
      unsupported_rules: [...UNSUPPORTED_ERC_RULES],
    };
  }

  const symbols = project.schematic.symbols || [];
  const nets = project.schematic.nets || [];
  const noConnects = new Set(project.schematic.no_connects || []);
  const symByRef = new Map(symbols.map((s) => [s.ref, s]));
  const issues = [];
  let seq = 1;

  const pushIssue = (item) => {
    issues.push({ id: `erc-${seq++}`, ...item });
  };

  // Track which nets each pin belongs to
  const netsByPin = new Map(); // "REF.PIN" -> [netName]
  const resolvedNets = [];

  for (const net of nets) {
    const resolvedPins = [];
    for (const rawPin of net.pins || []) {
      const parsed = parsePinRef(rawPin);
      if (!parsed) {
        pushIssue({
          severity: 'error',
          code: 'pin_map_mismatch',
          rule: 'Net pin reference',
          title: `Malformed pin reference "${rawPin}" on net ${net.name}`,
          message: `Net "${net.name}" references "${rawPin}", which is not in REF.PIN format.`,
          suggestion: 'Use "U1.5" style pin references matching an existing symbol and pin number.',
          net: net.name,
          refs: [],
          pins: [rawPin],
          location: [15, 15],
        });
        continue;
      }
      const sym = symByRef.get(parsed.ref);
      const symDef = sym ? getSymbol(sym.symbol_id) : null;
      const pinDef = symDef?.pins?.find((p) => String(p.number) === String(parsed.pin));
      if (!sym || !symDef || !pinDef) {
        pushIssue({
          severity: 'error',
          code: 'pin_map_mismatch',
          rule: 'Symbol pin integrity',
          title: `Unknown pin ${rawPin} on net ${net.name}`,
          message: `Net "${net.name}" connects to ${rawPin}, but ${
            !sym
              ? `symbol ${parsed.ref} does not exist`
              : `symbol ${sym.ref} (${sym.symbol_id}) has no pin ${parsed.pin}`
          }.`,
          suggestion: `Remove ${rawPin} from net ${net.name} or bind the matching symbol.`,
          net: net.name,
          refs: sym ? [sym.ref] : [],
          pins: [rawPin],
          location: sym ? [sym.x + 5, sym.y + 4] : [15, 15],
        });
        continue;
      }
      const key = `${sym.ref}.${pinDef.number}`;
      if (!netsByPin.has(key)) netsByPin.set(key, []);
      if (!netsByPin.get(key).includes(net.name)) netsByPin.get(key).push(net.name);
      resolvedPins.push({
        key,
        ref: sym.ref,
        sym,
        pin: pinDef,
        pos: pinSchematicPosition(sym, pinDef),
      });
    }
    resolvedNets.push({ net, pins: resolvedPins });
  }

  // Flag multi-net pin shorts (a single pin attached to two distinct nets simultaneously)
  for (const [pinKey, netList] of netsByPin.entries()) {
    if (netList.length > 1) {
      const parsed = parsePinRef(pinKey);
      const sym = parsed ? symByRef.get(parsed.ref) : null;
      const def = sym ? getSymbol(sym.symbol_id) : null;
      const pinDef = def?.pins?.find((p) => String(p.number) === parsed.pin);
      pushIssue({
        severity: 'error',
        code: 'pin_map_mismatch',
        rule: 'Single-net pin assignment',
        title: `Pin ${pinKey} shorted across multiple nets (${netList.join(', ')})`,
        message: `Pin ${pinKey} appears in multiple distinct nets: ${netList.join(', ')}.`,
        suggestion: `Keep ${pinKey} on a single net or merge the nets intentionally.`,
        net: netList[0],
        refs: sym ? [sym.ref] : [],
        pins: [pinKey],
        location: sym && pinDef ? pinSchematicPosition(sym, pinDef) : [15, 15],
      });
    }
  }

  // Build passive DC-driver propagation ONLY across DC-conductive passives (resistors, NOT capacitors or LEDs!).
  const netHasActiveDriver = new Map();
  for (const { net, pins } of resolvedNets) {
    const hasDriver = pins.some(
      (p) =>
        p.pin.type === 'output' ||
        p.pin.type === 'power_out' ||
        p.pin.type === 'bidirectional'
    );
    netHasActiveDriver.set(net.name, hasDriver);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const sym of symbols) {
      const def = getSymbol(sym.symbol_id);
      // Only resistors pass DC bias (pull-up / pull-down / series resistor); capacitors block DC and LEDs are directional.
      if (!def || def.category !== 'resistor' || def.pins.length !== 2) continue;
      const n1 = netsByPin.get(`${sym.ref}.${def.pins[0].number}`) || [];
      const n2 = netsByPin.get(`${sym.ref}.${def.pins[1].number}`) || [];
      const drv1 = n1.some((n) => netHasActiveDriver.get(n));
      const drv2 = n2.some((n) => netHasActiveDriver.get(n));
      if (drv1 && !drv2) {
        for (const n of n2) {
          if (!netHasActiveDriver.get(n)) {
            netHasActiveDriver.set(n, true);
            changed = true;
          }
        }
      } else if (drv2 && !drv1) {
        for (const n of n1) {
          if (!netHasActiveDriver.get(n)) {
            netHasActiveDriver.set(n, true);
            changed = true;
          }
        }
      }
    }
  }

  // 1. Check symbol-to-part & symbol-to-footprint pin map integrity + unconnected / unpowered pins
  for (const sym of symbols) {
    const symDef = getSymbol(sym.symbol_id);
    if (!symDef) {
      pushIssue({
        severity: 'error',
        code: 'pin_map_mismatch',
        rule: 'Symbol library integrity',
        title: `Unknown symbol "${sym.symbol_id}" on ${sym.ref}`,
        message: `Component ${sym.ref} references unknown symbol "${sym.symbol_id}".`,
        suggestion: 'Bind a valid part from the BoardLab catalog.',
        net: null,
        refs: [sym.ref],
        pins: [],
        location: [sym.x || 15, sym.y || 15],
      });
      continue;
    }

    // Verify bound catalog part matches the symbol's electrical definition
    if (sym.part_id) {
      const catPart = getPart(sym.part_id);
      if (catPart && catPart.symbol_id !== sym.symbol_id) {
        pushIssue({
          severity: 'error',
          code: 'pin_map_mismatch',
          rule: 'Part-to-symbol compatibility',
          title: `Incompatible part ${catPart.mpn} (${catPart.lcsc}) bound to ${sym.ref} (${symDef.name})`,
          message: `${sym.ref} uses symbol "${sym.symbol_id}", but bound catalog part ${catPart.mpn} (${catPart.lcsc}) requires symbol "${catPart.symbol_id}". Pin electrical definitions do not match.`,
          suggestion: `Bind a catalog part matching "${sym.symbol_id}" to ${sym.ref}.`,
          net: null,
          refs: [sym.ref],
          pins: [],
          location: [sym.x + symDef.width * 0.5, sym.y + symDef.height * 0.5],
        });
      }
    }

    const fp = getFootprint(sym.footprint_id);
    if (!fp) {
      pushIssue({
        severity: 'error',
        code: 'pin_map_mismatch',
        rule: 'Symbol-to-footprint pin map',
        title: `Missing footprint on ${sym.ref}`,
        message: `${sym.ref} (${sym.value || symDef.name}) has no valid footprint ("${sym.footprint_id || 'none'}").`,
        suggestion: `Bind an LCSC/JLCPCB part with a valid footprint to ${sym.ref}.`,
        net: null,
        refs: [sym.ref],
        pins: [],
        location: [sym.x + symDef.width * 0.5, sym.y + symDef.height * 0.5],
      });
    } else {
      const padNums = new Set(fp.pads.map((p) => String(p.number)));
      const missingPads = symDef.pins
        .filter((p) => !padNums.has(String(p.number)))
        .map((p) => `${p.number} (${p.name})`);
      if (missingPads.length > 0) {
        pushIssue({
          severity: 'error',
          code: 'pin_map_mismatch',
          rule: 'Symbol-to-footprint pin map',
          title: `Footprint pin-map mismatch on ${sym.ref}`,
          message: `${sym.ref} symbol (${symDef.id}) defines pin(s) ${missingPads.join(', ')}, which do not exist in footprint "${fp.id}" (pads: ${[...padNums].join(', ')}).`,
          suggestion: `Bind a compatible footprint to ${sym.ref} whose pads cover every symbol pin.`,
          net: null,
          refs: [sym.ref],
          pins: symDef.pins
            .filter((p) => !padNums.has(String(p.number)))
            .map((p) => `${sym.ref}.${p.number}`),
          location: [sym.x + symDef.width * 0.5, sym.y + symDef.height * 0.5],
        });
      }
    }

    for (const pin of symDef.pins) {
      const key = `${sym.ref}.${pin.number}`;
      const connectedNets = netsByPin.get(key) || [];
      const pos = pinSchematicPosition(sym, pin);
      if (connectedNets.length === 0) {
        if (pin.type === 'power_in') {
          pushIssue({
            severity: 'error',
            code: 'missing_power',
            rule: 'Power supply completeness',
            title: `Unpowered power pin ${sym.ref}.${pin.number} (${pin.name})`,
            message: `Power input pin ${sym.ref}.${pin.number} (${pin.name}) is not connected to any power rail.`,
            suggestion: `Connect ${key} to the appropriate supply net (e.g. ${pin.voltage_v === 0 ? 'GND' : pin.voltage_v ? `${pin.voltage_v}V rail` : 'power net'}).`,
            net: null,
            refs: [sym.ref],
            pins: [key],
            location: pos,
          });
        } else if (!noConnects.has(key)) {
          if (pin.type === 'input') {
            pushIssue({
              severity: 'error',
              code: 'input_undriven',
              rule: 'Driven input pins',
              title: `Floating input pin ${sym.ref}.${pin.number} (${pin.name})`,
              message: `Input pin ${sym.ref}.${pin.number} (${pin.name}) is left floating with no driver and no no-connect marker.`,
              suggestion: `Wire ${key} to a driving output/rail, or mark it no-connect if intentionally unused.`,
              net: null,
              refs: [sym.ref],
              pins: [key],
              location: pos,
            });
          } else {
            pushIssue({
              severity: 'warning',
              code: 'unconnected_pin',
              rule: 'Unconnected pins',
              title: `Unconnected pin ${sym.ref}.${pin.number} (${pin.name})`,
              message: `Pin ${sym.ref}.${pin.number} (${pin.name}, ${pin.type}) is not wired to any net.`,
              suggestion: `Wire ${key} to a net or explicitly mark it as no-connect with set_no_connect.`,
              net: null,
              refs: [sym.ref],
              pins: [key],
              location: pos,
            });
          }
        }
      }
    }
  }

  // 2. Per-net electrical checks
  for (const { net, pins } of resolvedNets) {
    if (pins.length === 0) continue;
    const avgX = pins.reduce((acc, p) => acc + p.pos[0], 0) / pins.length;
    const avgY = pins.reduce((acc, p) => acc + p.pos[1], 0) / pins.length;

    const outputs = pins.filter((p) => p.pin.type === 'output');
    const powerOuts = pins.filter((p) => p.pin.type === 'power_out');
    const bidirs = pins.filter((p) => p.pin.type === 'bidirectional');
    const inputs = pins.filter((p) => p.pin.type === 'input');
    const powerIns = pins.filter((p) => p.pin.type === 'power_in');
    const hardDrivers = [...outputs, ...powerOuts];

    // 2a. Single-pin dangling net warning (skip if already caught by undriven input / missing power)
    if (pins.length === 1 && !noConnects.has(pins[0].key) && pins[0].pin.type !== 'input' && pins[0].pin.type !== 'power_in') {
      const lone = pins[0];
      pushIssue({
        severity: 'warning',
        code: 'unconnected_pin',
        rule: 'Unconnected pins',
        title: `Single-pin net ${net.name} (${lone.ref}.${lone.pin.number})`,
        message: `Net "${net.name}" connects only to ${lone.ref}.${lone.pin.number} (${lone.pin.name}) with no destination pin.`,
        suggestion: `Connect another pin to net "${net.name}" or mark ${lone.key} as no-connect.`,
        net: net.name,
        refs: [lone.ref],
        pins: [lone.key],
        location: lone.pos,
      });
    }

    // 2b. Output-to-output conflict (allow multiple 0V GND return references sharing ground)
    const allGroundRefs =
      hardDrivers.length >= 2 &&
      hardDrivers.every((p) => p.pin.type === 'power_out' && p.pin.voltage_v === 0);
    if (hardDrivers.length >= 2 && !allGroundRefs) {
      const desc = hardDrivers.map((p) => `${p.ref}.${p.pin.number} (${p.pin.name})`).join(', ');
      const isTxConflict = hardDrivers.every((p) => /tx/i.test(p.pin.name));
      pushIssue({
        severity: 'error',
        code: 'output_conflict',
        rule: 'No output-to-output contention',
        title: `Output conflict on net ${net.name} (${hardDrivers.map((p) => `${p.ref}.${p.pin.name}`).join(' ↔ ')})`,
        message: `${hardDrivers.length} outputs drive net "${net.name}" simultaneously: ${desc}. Direct output contention can short-circuit push-pull drivers and prevent communication.`,
        suggestion: isTxConflict
          ? `Cross the UART lines so each TXD output drives the opposite device's RXD input (TX ↔ RX).`
          : `Remove extra drivers from net "${net.name}" so only a single output drives the net.`,
        net: net.name,
        refs: [...new Set(hardDrivers.map((p) => p.ref))],
        pins: hardDrivers.map((p) => p.key),
        location: [avgX, avgY],
      });
    }

    // 2c. Undriven inputs (e.g. RX <-> RX wired together with no TX output!)
    if (inputs.length > 0 && !netHasActiveDriver.get(net.name)) {
      const desc = inputs.map((p) => `${p.ref}.${p.pin.number} (${p.pin.name})`).join(', ');
      const isRxPair = inputs.length >= 2 && inputs.every((p) => /rx/i.test(p.pin.name));
      pushIssue({
        severity: 'error',
        code: 'input_undriven',
        rule: 'Driven input pins',
        title: `Undriven input(s) on net ${net.name} (${inputs.map((p) => `${p.ref}.${p.pin.name}`).join(' ↔ ')})`,
        message: `Net "${net.name}" connects input pin(s) ${desc} with no driving output, bidirectional pin, or DC pull-up/pull-down rail.`,
        suggestion: isRxPair
          ? `Cross the UART lines so each RXD input is driven by the partner device's TXD output.`
          : `Connect net "${net.name}" to an output driver or pull-up/pull-down rail.`,
        net: net.name,
        refs: [...new Set(inputs.map((p) => p.ref))],
        pins: inputs.map((p) => p.key),
        location: [avgX, avgY],
      });
    }

    // 2d. Missing power source on a power_in net
    if (powerIns.length > 0 && powerOuts.length === 0) {
      const desc = powerIns.map((p) => `${p.ref}.${p.pin.number} (${p.pin.name})`).join(', ');
      pushIssue({
        severity: 'error',
        code: 'missing_power',
        rule: 'Power supply completeness',
        title: `No power source driving net ${net.name}`,
        message: `Power input pin(s) ${desc} on net "${net.name}" have no power_out source driving this rail.`,
        suggestion: `Connect a voltage regulator output or connector power source to net "${net.name}".`,
        net: net.name,
        refs: [...new Set(powerIns.map((p) => p.ref))],
        pins: powerIns.map((p) => p.key),
        location: [avgX, avgY],
      });
    }

    // 2e. Voltage domain compatibility (over-voltage AND supply-to-GND / under-voltage on power_in pins!)
    const voltageDrivers = [...hardDrivers, ...bidirs];
    const drivenVoltages = voltageDrivers
      .map((p) => p.pin.voltage_v)
      .filter((v) => typeof v === 'number' && Number.isFinite(v));
    if (drivenVoltages.length > 0) {
      const maxDrivenV = Math.max(...drivenVoltages);
      const minDrivenV = Math.min(...drivenVoltages);
      if (maxDrivenV - minDrivenV > 0.5) {
        pushIssue({
          severity: 'error',
          code: 'voltage_domain_mismatch',
          rule: 'Voltage domain compatibility',
          title: `Conflicting supply voltages on net ${net.name} (${minDrivenV}V vs ${maxDrivenV}V)`,
          message: `Net "${net.name}" shorts drivers at ${minDrivenV}V and ${maxDrivenV}V together.`,
          suggestion: `Separate the ${minDrivenV}V and ${maxDrivenV}V nets.`,
          net: net.name,
          refs: [...new Set(voltageDrivers.map((p) => p.ref))],
          pins: voltageDrivers.map((p) => p.key),
          location: [avgX, avgY],
        });
      }
      for (const p of pins) {
        const limitV =
          typeof p.pin.max_voltage_v === 'number'
            ? p.pin.max_voltage_v
            : typeof p.pin.voltage_v === 'number'
              ? p.pin.voltage_v + 0.4
              : null;
        if (limitV !== null && maxDrivenV > limitV + 0.05) {
          pushIssue({
            severity: 'error',
            code: 'voltage_domain_mismatch',
            rule: 'Voltage domain compatibility',
            title: `Over-voltage on ${p.ref}.${p.pin.number} (${p.pin.name}) via net ${net.name}`,
            message: `Net "${net.name}" is driven at ${maxDrivenV}V, exceeding ${p.ref}.${p.pin.number} (${p.pin.name}) maximum rating of ${limitV}V.`,
            suggestion: `Move ${p.key} to a ${p.pin.voltage_v ?? 3.3}V rail or insert a voltage regulator / level shifter.`,
            net: net.name,
            refs: [p.ref],
            pins: [p.key],
            location: p.pos,
          });
        }
        // Catch positive supply pins wired to GND (0V) or an under-voltage rail
        // CH340C VCC (symbol pin 1) operates on either 3.3 V (single-supply with V3) or 5 V.
        const minExpectedV =
          p.sym.part_id === 'ch340c' && String(p.pin.number) === '1'
            ? 3.3
            : p.pin.voltage_v;
        if (
          p.pin.type === 'power_in' &&
          typeof minExpectedV === 'number' &&
          minExpectedV > 0.5 &&
          maxDrivenV < minExpectedV - 0.5
        ) {
          pushIssue({
            severity: 'error',
            code: 'voltage_domain_mismatch',
            rule: 'Voltage domain compatibility',
            title: `Supply mismatch on ${p.ref}.${p.pin.number} (${p.pin.name}) wired to ${maxDrivenV}V net ${net.name}`,
            message: `Power pin ${p.ref}.${p.pin.number} (${p.pin.name}) expects ${minExpectedV}V, but net "${net.name}" is driven at ${maxDrivenV}V.`,
            suggestion: `Connect ${p.key} to a ${minExpectedV}V power rail instead of "${net.name}".`,
            net: net.name,
            refs: [p.ref],
            pins: [p.key],
            location: p.pos,
          });
        }
      }
    }
  }

  // 3. Part-specific internal regulator contention (CH340C at 5 V VCC drives V3 internally at 3.3 V)
  const netByName = new Map(resolvedNets.map((r) => [r.net.name, r]));
  for (const sym of symbols) {
    if (sym.part_id !== 'ch340c') continue;
    const vccNetName = (netsByPin.get(`${sym.ref}.1`) || [])[0];
    const v3NetName = (netsByPin.get(`${sym.ref}.7`) || [])[0];
    if (!vccNetName || !v3NetName || vccNetName === v3NetName) continue;
    const vccNet = netByName.get(vccNetName);
    const v3Net = netByName.get(v3NetName);
    if (!vccNet || !v3Net) continue;
    const vccVoltages = vccNet.pins
      .filter((p) => p.pin.type === 'power_out' || p.pin.type === 'output' || p.pin.type === 'bidirectional')
      .map((p) => p.pin.voltage_v)
      .filter((v) => typeof v === 'number' && Number.isFinite(v));
    const vccV = vccVoltages.length ? Math.max(...vccVoltages) : 0;
    const v3PowerOuts = v3Net.pins.filter((p) => p.pin.type === 'power_out');
    if (vccV > 4.0 && v3PowerOuts.length > 0) {
      const symDef = getSymbol(sym.symbol_id);
      const v3PinDef = symDef?.pins?.find((p) => String(p.number) === '7');
      const drivers = v3PowerOuts.map((p) => `${p.ref}.${p.pin.number} (${p.pin.name})`).join(', ');
      pushIssue({
        severity: 'error',
        code: 'output_conflict',
        rule: 'Internal regulator contention',
        title: `CH340C ${sym.ref}.7 (V3) conflicts with external supply on net ${v3NetName}`,
        message: `${sym.ref} (CH340C) has VCC (${sym.ref}.1) on ${vccV}V net "${vccNetName}", so its internal 3.3V regulator drives V3 (${sym.ref}.7) against external source ${drivers} on "${v3NetName}".`,
        suggestion: `For 3.3V single-supply operation, move ${sym.ref}.1 (VCC) to "${v3NetName}" so both VCC and V3 share 3.3V; or for 5V operation, disconnect ${sym.ref}.7 (V3) from "${v3NetName}" and decouple it only with a 100 nF capacitor to GND.`,
        net: v3NetName,
        refs: [...new Set([sym.ref, ...v3PowerOuts.map((p) => p.ref)])],
        pins: [`${sym.ref}.1`, `${sym.ref}.7`, ...v3PowerOuts.map((p) => p.key)],
        location: v3PinDef ? pinSchematicPosition(sym, v3PinDef) : [sym.x + 5, sym.y + 4],
      });
    }
  }

  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;

  return {
    passed: errorCount === 0,
    error_count: errorCount,
    warning_count: warningCount,
    checked_symbols: symbols.length,
    checked_nets: nets.length,
    issues,
    unsupported_rules: [...UNSUPPORTED_ERC_RULES],
  };
}

/**
 * Plain-English summary of an ERC report.
 */
export function explainErcSummary(erc) {
  if (!erc) return 'ERC has not been run on this schematic yet.';
  const status = erc.passed
    ? 'ERC passed with 0 errors'
    : `ERC caught ${erc.error_count} error${erc.error_count === 1 ? '' : 's'}`;
  const warn =
    erc.warning_count > 0
      ? ` and ${erc.warning_count} warning${erc.warning_count === 1 ? '' : 's'}`
      : ' and 0 warnings';
  return `${status}${warn} across ${erc.checked_symbols} symbols and ${erc.checked_nets} nets. (${erc.unsupported_rules?.length || 0} verification domains remain outside built-in ERC.)`;
}

/**
 * Plain-English explanation for a single ERC issue.
 */
export function explainErcIssue(issue) {
  if (!issue) return null;
  return {
    id: issue.id,
    kind: 'erc',
    severity: issue.severity,
    code: issue.code,
    rule: issue.rule,
    title: issue.title,
    net: issue.net,
    refs: issue.refs,
    pins: issue.pins,
    location: issue.location,
    explanation: `${issueSeverity(issue)} · ${issue.message}`,
    recommended_action: issue.suggestion,
  };
}
