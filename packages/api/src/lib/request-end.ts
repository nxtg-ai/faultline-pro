import type { FastifyReply, FastifyRequest, RouteOptions } from 'fastify';

/**
 * What a request holds (room for its body, claims reserved for it) is given back when the
 * request is over. Fastify's onResponse does not run when the caller has left before the
 * answer, so the end is watched here: the connection closed and no handler at work.
 */
interface Course { closed: boolean; atWork: boolean; ends: Array<() => void> }
const courses = new WeakMap<FastifyRequest, Course>();

function courseOf(request: FastifyRequest): Course {
  let course = courses.get(request);
  if (course === undefined) {
    course = { closed: false, atWork: false, ends: [] };
    courses.set(request, course);
  }
  return course;
}

/** Everything `atEnd` was given for this request runs, once. */
export function endRequest(request: FastifyRequest): void {
  for (const end of courseOf(request).ends.splice(0)) end();
}

/** Run `end` when the request is over, answered or not. */
export function atEnd(request: FastifyRequest, end: () => void): void {
  courseOf(request).ends.push(end);
}

/** Watch the connection of a request that has just come in. */
export function watchConnection(request: FastifyRequest, reply: FastifyReply): void {
  reply.raw.once('close', () => {
    const course = courseOf(request);
    course.closed = true;
    if (!course.atWork) endRequest(request);
  });
}

/** An answer to a caller who has left: nothing more follows it. */
export function afterSend(request: FastifyRequest): void {
  if (courseOf(request).closed) setImmediate(() => { if (!courseOf(request).atWork) endRequest(request); });
}

/** Have `route`'s handler tell when it starts (`started`) and ends. */
export function watchHandler(route: RouteOptions, started: (request: FastifyRequest) => void): void {
  const { handler } = route;
  if (typeof handler !== 'function') return;
  route.handler = function watched(request, reply) {
    const course = courseOf(request);
    const stopped = (): void => {
      course.atWork = false;
      if (course.closed) endRequest(request);
    };
    course.atWork = true;
    started(request);
    let answer: unknown;
    try {
      answer = handler.call(this, request, reply);
    } catch (error) {
      stopped();
      throw error;
    }
    if (typeof (answer as Promise<unknown> | undefined)?.then === 'function') (answer as Promise<unknown>).then(stopped, stopped);
    else stopped();
    return answer as ReturnType<typeof handler>;
  };
}
