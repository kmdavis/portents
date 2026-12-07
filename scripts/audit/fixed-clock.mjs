const NativeDate = Date;
const fixedTime = NativeDate.parse("2000-01-01T00:00:00.000Z");

class FixedDate extends NativeDate {
	constructor(...args) {
		super(...(args.length === 0 ? [fixedTime] : args));
	}

	static now() {
		return fixedTime;
	}
}

globalThis.Date = FixedDate;
