// Node's classes are functions: older packages make their own emitters and streams with `EventEmitter.call(this)`,
// `Readable.call(this, options)` and `util.inherits`, which an ES class refuses. `callable` makes a class's
// constructor a function that may also be called so: called with `new` (or by `super`) it constructs as the
// class does; called on an object it runs `init` on that object.
export function callable<C extends abstract new (...args: never[]) => object>(Class: C, init: (this: object, ...args: unknown[]) => void): C {
  const F = function (this: object, ...args: unknown[]) {
    if (new.target) return Reflect.construct(Class, args, new.target) as object;
    init.apply(this, args);
    return undefined;
  } as unknown as C;
  Object.defineProperty(F, "name", { value: Class.name });
  Object.defineProperty(F, "length", { value: Class.length });
  Object.setPrototypeOf(F, Object.getPrototypeOf(Class));
  for (const key of Reflect.ownKeys(Class)) {
    if (key === "prototype" || key === "name" || key === "length") continue;
    Object.defineProperty(F, key, Reflect.getOwnPropertyDescriptor(Class, key)!);
  }
  Object.defineProperty(F, "prototype", { value: Class.prototype, writable: false });
  Object.defineProperty(Class.prototype, "constructor", { value: F, writable: true, configurable: true, enumerable: false });
  return F;
}
