export const onMeasuredFrame = <T>(measure: () => T | null, ready: (measurement: T) => void): (() => void) => {
  let frame: number;
  const sample = (): void => {
    frame = requestAnimationFrame(() => {
      const measurement = measure();
      if (measurement === null) sample();
      else ready(measurement);
    });
  };
  sample();
  return () => cancelAnimationFrame(frame);
};
