/** Sample standard deviation of the last `size` values. */
export class RollingDeviation {
	private readonly size: number;
	private readonly values: number[] = [];

	constructor(size: number) {
		this.size = size;
	}

	get count(): number {
		return this.values.length;
	}

	add(value: number) {
		this.values.push(value);
		if (this.values.length > this.size) this.values.shift();
	}

	/** Null until there are `size` values. */
	value(): number | null {
		const n = this.values.length;
		if (n < this.size || n < 2) return null;
		const mean = this.values.reduce((sum, v) => sum + v, 0) / n;
		return Math.sqrt(this.values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / (n - 1));
	}
}
