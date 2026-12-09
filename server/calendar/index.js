/**
 * Consolidated Calendar module
 * Reduces from 5 tools to 1 tool with operation parameters
 */

const { ensureAuthenticated } = require('../auth');
const { callGraphAPI } = require('../utils/graph-api');
const config = require('../config');
const { safeTool } = require('../utils/errors');
const { renderOutbound } = require('../utils/outbound-format');

/**
 * Check if a datetime string already has a timezone indicator (Z, +offset, or -offset).
 * Prevents double-appending Z to strings that already carry tz info.
 */
function hasTzIndicator(dt) {
  if (!dt) return false;
  if (dt.endsWith('Z')) return true;
  // Check for +HH:MM or -HH:MM offset at end (e.g. "...T15:00:00-05:00")
  return /[+-]\d{2}:\d{2}$/.test(dt);
}

/**
 * Unified calendar handler for all calendar operations
 */
async function handleCalendar(args) {
  const { operation, ...params } = args;
  
  if (!operation) {
    return {
      content: [{ 
        type: "text", 
        text: "Missing required parameter: operation. Valid operations are: list, create, get, update, delete" 
      }]
    };
  }
  
  try {
    const accessToken = await ensureAuthenticated();
    
    switch (operation) {
      case 'list':
        return await listCalendarEvents(accessToken, params);
      case 'create':
        return await createCalendarEvent(accessToken, params);
      case 'find':
        return await findMeetingTimes(accessToken, params);
      case 'get':
        return await getCalendarEvent(accessToken, params);
      case 'update':
        return await updateCalendarEvent(accessToken, params);
      case 'delete':
        return await deleteCalendarEvent(accessToken, params);
      default:
        return {
          content: [{ 
            type: "text", 
            text: `Invalid operation: ${operation}. Valid operations are: list, create, get, update, delete` 
          }]
        };
    }
  } catch (error) {
    console.error(`Error in calendar ${operation}:`, error);
    return {
      content: [{ type: "text", text: `Error in calendar ${operation}: ${error.message}` }]
    };
  }
}

// Implementation functions (existing logic from original files)

async function listCalendarEvents(accessToken, params) {
  const { startDateTime, endDateTime, maxResults = 10 } = params;
  
  console.error(`Calendar list request with startDateTime: ${startDateTime}, endDateTime: ${endDateTime}`);
  
  const queryParams = {
    $select: config.CALENDAR_SELECT_FIELDS,
    $orderby: 'start/dateTime',
    $top: maxResults
  };
  
  // Add date filter if provided
  if (startDateTime || endDateTime) {
    const filters = [];
    if (startDateTime) {
      // Only append Z if no timezone indicator already present
      const formattedStartDateTime = hasTzIndicator(startDateTime)
        ? startDateTime
        : `${startDateTime}Z`;

      filters.push(`start/dateTime ge '${formattedStartDateTime}'`);
      console.error(`Using start filter: start/dateTime ge '${formattedStartDateTime}'`);
    }
    if (endDateTime) {
      const formattedEndDateTime = hasTzIndicator(endDateTime)
        ? endDateTime
        : `${endDateTime}Z`;

      filters.push(`end/dateTime le '${formattedEndDateTime}'`);
      console.error(`Using end filter: end/dateTime le '${formattedEndDateTime}'`);
    }
    queryParams.$filter = filters.join(' and ');
  }
  
  // Query calendarView across ALL user calendars to capture accepted invites,
  // Teams channel meetings, and shared calendar events — not just the default calendar.
  if (startDateTime && endDateTime) {
    const formattedStartDateTime = hasTzIndicator(startDateTime) ? startDateTime : `${startDateTime}Z`;
    const formattedEndDateTime = hasTzIndicator(endDateTime) ? endDateTime : `${endDateTime}Z`;

    const viewParams = {
      $select: config.CALENDAR_SELECT_FIELDS,
      $orderby: 'start/dateTime',
      $top: maxResults,
      startDateTime: formattedStartDateTime,
      endDateTime: formattedEndDateTime
    };

    // Get all calendars, then query calendarView for each
    const calendarsResponse = await callGraphAPI(
      accessToken,
      'GET',
      'me/calendars',
      null,
      { $select: 'id,name' }
    );

    const calendars = (calendarsResponse.value || []).filter(
      cal => !['Birthdays'].includes(cal.name)
    );

    const allEvents = [];
    const seenKeys = new Set();

    for (const cal of calendars) {
      try {
        const calEvents = await callGraphAPI(
          accessToken,
          'GET',
          `me/calendars/${cal.id}/calendarView`,
          null,
          viewParams
        );
        for (const event of (calEvents.value || [])) {
          // Deduplicate by subject + start time — the same logical event has
          // different IDs across calendars (default vs shared/followed).
          // Strip "Following: " prefix so followed events match their originals.
          const normSubject = (event.subject || '').replace(/^Following:\s*/i, '');
          const dedupeKey = `${normSubject}|${event.start.dateTime}`;
          if (!seenKeys.has(dedupeKey)) {
            seenKeys.add(dedupeKey);
            allEvents.push(event);
          }
        }
      } catch (calError) {
        console.error(`Skipping calendar ${cal.name}: ${calError.message}`);
      }
    }

    // Sort by start time and apply maxResults limit
    allEvents.sort((a, b) => new Date(a.start.dateTime) - new Date(b.start.dateTime));
    const limited = allEvents.slice(0, maxResults);

    console.error(`Cross-calendar query: ${calendars.length} calendars, ${allEvents.length} total events`);
    return formatCalendarResponse({ value: limited });
  }

  // No date range: fall back to /me/events (default calendar only — accepted limitation)
  const response = await callGraphAPI(
    accessToken,
    'GET',
    'me/events',
    null,
    queryParams
  );

  return formatCalendarResponse(response);
}

/**
 * Helper function to format calendar response
 */
function formatCalendarResponse(response) {
  if (!response.value || response.value.length === 0) {
    return {
      content: [{ type: "text", text: "No calendar events found." }]
    };
  }
  
  const eventsList = response.value.map((event, index) => {
    const startTime = config.formatDateTime(event.start.dateTime, event.start.timeZone);
    const endTime = config.formatDateTime(event.end.dateTime, event.end.timeZone);
    return `${index + 1}. ${event.subject}\n   Start: ${startTime}\n   End: ${endTime}\n   Location: ${event.location.displayName || 'N/A'}\n   ID: ${event.id}\n`;
  }).join('\n');
  
  return {
    content: [{ 
      type: "text", 
      text: `Found ${response.value.length} calendar events:\n\n${eventsList}` 
    }]
  }
}

async function createCalendarEvent(accessToken, params) {
  const { subject, content, start, end, location, attendees, isOnlineMeeting, recurrence } = params;
  
  if (!subject || !start || !end) {
    return {
      content: [{ 
        type: "text", 
        text: "Missing required parameters: subject, start, and end" 
      }]
    };
  }
  
  const { html: renderedContent } = renderOutbound({ content: content || "", target: 'email', signOff: '' });

  const event = {
    subject: subject,
    body: {
      contentType: "HTML",
      content: renderedContent
    },
    start: {
      dateTime: start,
      timeZone: config.getMsTimezone()
    },
    end: {
      dateTime: end,
      timeZone: config.getMsTimezone()
    }
  };
  
  if (location) {
    event.location = { displayName: location };
  }
  
  if (attendees && attendees.length > 0) {
    event.attendees = buildAttendees(attendees);
  }
  
  if (isOnlineMeeting) {
    event.isOnlineMeeting = true;
    event.onlineMeetingProvider = "teamsForBusiness";
  }
  
  // Add recurrence support
  if (recurrence) {
    event.recurrence = {
      pattern: {
        type: recurrence.pattern.type, // daily, weekly, absoluteMonthly, relativeMonthly, absoluteYearly, relativeYearly
        interval: recurrence.pattern.interval || 1,
        daysOfWeek: recurrence.pattern.daysOfWeek, // for weekly: ["monday", "wednesday"]
        dayOfMonth: recurrence.pattern.dayOfMonth, // for absoluteMonthly
        month: recurrence.pattern.month, // for yearly patterns
        firstDayOfWeek: recurrence.pattern.firstDayOfWeek || 'sunday',
        index: recurrence.pattern.index // for relativeMonthly: "first", "second", "third", "fourth", "last"
      },
      range: {
        type: recurrence.range.type, // endDate, noEnd, numbered
        startDate: recurrence.range.startDate,
        endDate: recurrence.range.endDate,
        numberOfOccurrences: recurrence.range.numberOfOccurrences,
        recurrenceTimeZone: recurrence.range.recurrenceTimeZone || config.getMsTimezone()
      }
    };
  }
  
  const response = await callGraphAPI(
    accessToken,
    'POST',
    'me/calendar/events',
    event
  );

  return {
    content: [{
      type: "text",
      text: `Calendar event created successfully!\nEvent ID: ${response.id}`
    }]
  };
}

async function findMeetingTimes(accessToken, params) {
  const { attendees = [], meetingDurationMinutes, meetingDuration, maxCandidates = 5, isOrganizerOptional = false, returnSuggestionReasons = true, meetingLocation, timeConstraint, start, end, locationConstraint } = params;

  if (!attendees || !attendees.length) {
    return {
      content: [{
        type: "text",
        text: "Missing required parameter: attendees (provide at least one email or attendee object)"
      }]
    };
  }

  const request = {
    attendees: buildAttendees(attendees),
    meetingDuration: meetingDuration || `PT${Math.max(parseInt(meetingDurationMinutes, 10) || 30)}M`,
    maxCandidates,
    isOrganizerOptional,
    returnSuggestionReasons,
    timeConstraint: buildTimeConstraint(timeConstraint, start, end)
  };

  if (meetingLocation || locationConstraint) {
    request.meetingTimeLocations = [{
      displayName: meetingLocation || locationConstraint
    }];
  }

  const response = await callGraphAPI(
    accessToken,
    'POST',
    'me/findMeetingTimes',
    request
  );

  return formatFindMeetingTimesResponse(response);
}

const ATTENDEE_TYPES = ['required', 'optional', 'resource'];

// Accepts a plain email string (required) or {email|address, type?, name?}.
// Throws on anything else so a bad attendee fails loudly instead of being
// invited with the wrong type.
function buildAttendees(attendeesInput) {
  const built = attendeesInput.map(attendee => {
    if (typeof attendee === 'string') {
      return { emailAddress: { address: attendee }, type: 'required' };
    }

    if (!attendee || typeof attendee !== 'object') {
      throw new Error('Attendee must be an email string or an object {email, type?, name?}');
    }

    const address = attendee.email || attendee.address;
    if (!address) {
      throw new Error('Attendee object must contain an email or address property');
    }

    const type = attendee.type === undefined ? 'required' : String(attendee.type).toLowerCase();
    if (!ATTENDEE_TYPES.includes(type)) {
      throw new Error(`Invalid attendee type "${attendee.type}" for ${address}. Valid types: required, optional, resource`);
    }

    const emailAddress = { address };
    if (attendee.name) emailAddress.name = attendee.name;
    return { emailAddress, type };
  });

  // The same address listed with two different types is ambiguous: reject it
  // rather than let create, add and replace each pick a different winner.
  const typeByAddress = new Map();
  for (const a of built) {
    const key = a.emailAddress.address.toLowerCase();
    if (typeByAddress.has(key) && typeByAddress.get(key) !== a.type) {
      throw new Error(`Conflicting attendee types for ${a.emailAddress.address}: list each address once`);
    }
    typeByAddress.set(key, a.type);
  }
  return built;
}

// Graph documents the property as `timeSlots`; the request body it accepts is
// normalised to `timeslots` here. Any other shape throws: silently dropping a
// caller's window made Graph fall back to working hours (a wrong "busy" answer).
function buildTimeConstraint(explicitConstraint, start, end) {
  if (explicitConstraint !== undefined && explicitConstraint !== null) {
    const known = ['timeslots', 'timeSlots', 'activityDomain'];
    const isObject = typeof explicitConstraint === 'object' && !Array.isArray(explicitConstraint);
    const unknown = isObject ? Object.keys(explicitConstraint).filter(k => !known.includes(k)) : [];
    const hasBoth = isObject && explicitConstraint.timeSlots !== undefined && explicitConstraint.timeslots !== undefined;
    if (hasBoth) {
      throw new Error('Invalid timeConstraint: provide timeSlots or timeslots, not both');
    }
    const slots = isObject ? (explicitConstraint.timeSlots ?? explicitConstraint.timeslots) : undefined;

    if (!isObject || unknown.length || !Array.isArray(slots) || !slots.length) {
      throw new Error(
        'Invalid timeConstraint: expected {timeSlots: [{start: {dateTime, timeZone}, end: {dateTime, timeZone}}], activityDomain?: "work"|"personal"|"unrestricted"}' +
        (unknown.length ? `. Unrecognised keys: ${unknown.join(', ')}` : '. timeSlots must be a non-empty array')
      );
    }

    const normalised = { timeslots: slots };
    if (explicitConstraint.activityDomain) normalised.activityDomain = explicitConstraint.activityDomain;
    return normalised;
  }

  if (start && end) {
    return {
      timeslots: [{
        start: {
          dateTime: ensureGraphDateTime(start),
          timeZone: config.getMsTimezone()
        },
        end: {
          dateTime: ensureGraphDateTime(end),
          timeZone: config.getMsTimezone()
        }
      }]
    };
  }

  return undefined;
}

function ensureGraphDateTime(value) {
  if (!value) return value;
  if (value.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(value)) {
    return value;
  }
  return `${value}Z`;
}

function formatFindMeetingTimesResponse(response) {
  if (!response || !response.meetingTimeSuggestions || response.meetingTimeSuggestions.length === 0) {
    return {
      content: [{
        type: "text",
        text: "No common slots found from findMeetingTimes."
      }]
    };
  }

  // "Most attendees" (confidence below 100) means a required attendee has a
  // hard conflict in that window: never present it as clean. Tentative counts
  // as busy to Graph but may be usable, so it is named, not hidden.
  const summary = response.meetingTimeSuggestions.map((suggestion, idx) => {
    const slot = suggestion.meetingTimeSlot;
    const formattedStart = config.formatDateTime(slot.start.dateTime, slot.start.timeZone);
    const formattedEnd = config.formatDateTime(slot.end.dateTime, slot.end.timeZone);
    const reason = suggestion.suggestionReason || 'Recommended slot';
    const availability = suggestion.attendeeAvailability || [];
    const blockers = availability.filter(a => a.availability && a.availability !== 'free');
    const confidence = typeof suggestion.confidence === 'number' ? suggestion.confidence : null;
    let line = `${idx + 1}. ${formattedStart} - ${formattedEnd} (${reason})`;
    if ((confidence !== null && confidence < 100) || blockers.length) {
      line += `\n   CONFLICT: not every attendee is free (confidence ${confidence === null ? 'unknown' : confidence}).`;
      for (const b of blockers) {
        const who = (b.attendee && b.attendee.emailAddress && b.attendee.emailAddress.address) || 'attendee';
        const note = b.availability === 'tentative' ? 'tentative (Graph counts this as busy; may be usable, confirm with them)' : b.availability;
        line += `\n   - ${who}: ${note}`;
      }
    }
    return line;
  }).join('\n');

  return {
    content: [{
      type: "text",
      text: `Suggested meeting times:\n${summary}`
    }]
  };
}

async function getCalendarEvent(accessToken, params) {
  const { eventId } = params;
  
  if (!eventId) {
    return {
      content: [{ 
        type: "text", 
        text: "Missing required parameter: eventId" 
      }]
    };
  }
  
  const response = await callGraphAPI(
    accessToken,
    'GET',
    `me/events/${eventId}`,
    null,
    {
      $select: config.CALENDAR_SELECT_FIELDS
    }
  );

  const startTime = config.formatDateTime(response.start.dateTime, response.start.timeZone);
  const endTime = config.formatDateTime(response.end.dateTime, response.end.timeZone);

  let eventDetails = `Subject: ${response.subject}\n`;
  eventDetails += `Start: ${startTime}\n`;
  eventDetails += `End: ${endTime}\n`;
  eventDetails += `Location: ${response.location?.displayName || 'N/A'}\n`;
  eventDetails += `Online Meeting: ${response.isOnlineMeeting ? 'Yes' : 'No'}\n`;
  if (response.isOnlineMeeting && response.onlineMeeting?.joinUrl) {
    eventDetails += `Join URL: ${response.onlineMeeting.joinUrl}\n`;
  }

  // Surface recurrence shape. An occurrence looks identical to a standalone
  // event once formatted, which is how an attendee edit can land on a single
  // date instead of the series without anyone noticing.
  if (response.type && response.type !== 'singleInstance') {
    eventDetails += `Recurrence: ${response.type}\n`;
    if (response.seriesMasterId) {
      eventDetails += `Series master ID: ${response.seriesMasterId}\n`;
    }
  }

  if (response.attendees && response.attendees.length > 0) {
    eventDetails += `Attendees: ${response.attendees.map(a => a.emailAddress.address).join(', ')}\n`;
  }

  if (response.body?.content) {
    eventDetails += `\nDescription:\n${response.body.content}`;
  }
  
  return {
    content: [{ type: "text", text: eventDetails }]
  };
}

async function updateCalendarEvent(accessToken, params) {
  const { eventId, ...updateFields } = params;
  
  if (!eventId) {
    return {
      content: [{ 
        type: "text", 
        text: "Missing required parameter: eventId" 
      }]
    };
  }
  
  const allowedFields = ['subject', 'location', 'body', 'start', 'end', 'isOnlineMeeting', 'onlineMeetingProvider'];
  const update = {};
  // The event actually patched. Attendee edits retarget this to the series
  // master; everything else stays on the id the caller passed.
  let targetId = eventId;

  // Attendee changes travel a read-merge-patch path, not a blind PATCH. Graph
  // REPLACES the attendees collection on PATCH rather than appending to it, so
  // sending only the new people silently uninvites everyone already on the
  // event. Read the current roster first, merge, then send the union.
  // (Root cause of "update silently drops attendees": attendees was simply
  // absent from allowedFields, so the field was discarded before the PATCH.)
  if (updateFields.attendees !== undefined) {
    const { attendees, attendeeMode = 'add' } = updateFields;

    if (!Array.isArray(attendees)) {
      return {
        content: [{
          type: "text",
          text: "Invalid parameter: attendees must be an array of email addresses or attendee objects"
        }]
      };
    }

    if (!['add', 'remove', 'replace'].includes(attendeeMode)) {
      return {
        content: [{
          type: "text",
          text: `Invalid attendeeMode: ${attendeeMode}. Valid modes are: add (default), remove, replace`
        }]
      };
    }

    const incoming = buildAttendees(attendees);

    // Attendee edits target the SERIES, not one date. Graph ids returned by
    // list/find are occurrence ids; patching attendees on one detaches that
    // date as a series exception and leaves every other occurrence unchanged,
    // so the person appears invited to a single day. (Observed 2026-09-15:
    // mGrant Standup and Campfire each changed on one date only.) Resolve the
    // master first and edit that. Pass applyToOccurrence: true to deliberately
    // change a single date.
    if (!updateFields.applyToOccurrence) {
      const probe = await callGraphAPI(
        accessToken,
        'GET',
        `me/events/${eventId}`,
        null,
        { $select: 'type,seriesMasterId' }
      );
      if (probe.type === 'occurrence' || probe.type === 'exception') {
        if (!probe.seriesMasterId) {
          return {
            content: [{
              type: "text",
              text: `This event is a recurring ${probe.type} but Graph returned no seriesMasterId, so the series cannot be resolved. Re-run with applyToOccurrence: true to change only this date.`
            }]
          };
        }
        targetId = probe.seriesMasterId;
      }
    }

    if (attendeeMode === 'replace') {
      update.attendees = incoming;
    } else {
      // Read the live roster. $select travels as a query-params argument, not
      // inlined into the path: an occurrence id of a recurring series already
      // carries its own encoding, and appending a query string to it makes
      // Graph reject the whole id with "The Id is invalid." (Observed live
      // 2026-09-15 on mGrant Team - Campfire.) getCalendarEvent has always
      // passed $select this way; this path now matches it.
      const current = await callGraphAPI(
        accessToken,
        'GET',
        `me/events/${targetId}`,
        null,
        { $select: 'attendees' }
      );
      const existing = Array.isArray(current.attendees) ? current.attendees : [];
      const keyOf = a => a.emailAddress?.address?.toLowerCase();

      if (attendeeMode === 'remove') {
        const drop = new Set(incoming.map(keyOf).filter(Boolean));
        update.attendees = existing.filter(a => !drop.has(keyOf(a)));
      } else {
        // Additive merge. Existing entries win on collision so an already
        // invited person keeps their type and their RSVP status instead of
        // being reset to a fresh Required/none invitation.
        // Exception: an attendee object with an explicit `type` changes the
        // type of the existing entry (status kept). A plain string never does.
        const explicitType = new Map();
        attendees.forEach((raw, i) => {
          if (raw && typeof raw === 'object' && raw.type !== undefined) {
            explicitType.set(keyOf(incoming[i]), incoming[i].type);
          }
        });
        const retyped = existing.map(a => {
          const t = explicitType.get(keyOf(a));
          return t && t !== String(a.type || '').toLowerCase() ? { ...a, type: t } : a;
        });
        const seen = new Set(existing.map(keyOf).filter(Boolean));
        const additions = incoming.filter(a => {
          const key = keyOf(a);
          if (!key || seen.has(key)) return false;
          seen.add(key);
          return true;
        });
        update.attendees = [...retyped, ...additions];
      }
    }
  }

  // Build update object with allowed fields
  for (const [key, value] of Object.entries(updateFields)) {
    if (allowedFields.includes(key)) {
      if (key === 'location') {
        update.location = { displayName: value };
      } else if (key === 'body') {
        const { html: renderedBody } = renderOutbound({ content: value, target: 'email', signOff: '' });
        update.body = { contentType: "HTML", content: renderedBody };
      } else if (key === 'start' || key === 'end') {
        update[key] = { dateTime: value, timeZone: config.getMsTimezone() };
      } else {
        update[key] = value;
      }
    }
  }

  // Mirror createCalendarEvent's pairing: isOnlineMeeting must travel with
  // onlineMeetingProvider or Graph silently ignores it and the meeting has
  // no Teams link (the root cause of "update drops Teams linkage").
  if ('isOnlineMeeting' in update) {
    if (update.isOnlineMeeting) {
      update.onlineMeetingProvider = 'teamsForBusiness';
    } else if (!('onlineMeetingProvider' in updateFields)) {
      // Turning the meeting off: Graph does not accept null/'unknown' as a
      // reliable "unset provider" value here — the documented, verified-safe
      // approach is to omit onlineMeetingProvider from the PATCH entirely and
      // rely on isOnlineMeeting: false alone to drop the online-meeting flag.
      // (Graph API behavior: patching onlineMeetingProvider to null on an
      // event that already has a provider set returns a 400; the safe path
      // is "don't touch the field" rather than guessing an accepted sentinel.)
      delete update.onlineMeetingProvider;
    }
  }
  
  if (Object.keys(update).length === 0) {
    return {
      content: [{ 
        type: "text", 
        text: "No valid fields to update. Valid fields: subject, location, body, start, end, isOnlineMeeting, attendees"
      }]
    };
  }
  
  await callGraphAPI(
    accessToken,
    'PATCH',
    `me/events/${targetId}`,
    update
  );

  // Say which one was changed. "Updated successfully" on an occurrence reads
  // as if the whole series moved, which is how a single-date edit gets
  // reported as done.
  const scope = targetId === eventId
    ? "Calendar event updated successfully!"
    : "Calendar series updated successfully (applied to the whole recurring series, not one date).";

  return {
    content: [{ type: "text", text: scope }]
  };
}

async function deleteCalendarEvent(accessToken, params) {
  const { eventId, sendCancellations = true } = params;
  
  if (!eventId) {
    return {
      content: [{ 
        type: "text", 
        text: "Missing required parameter: eventId" 
      }]
    };
  }
  
  await callGraphAPI(
    accessToken,
    'DELETE',
    `me/events/${eventId}`,
    null,
    sendCancellations ? { sendCancellations: 'true' } : {}
  );
  
  return {
    content: [{ type: "text", text: "Calendar event deleted successfully!" }]
  };
}

// Export consolidated tool
const calendarTools = [
  {
    name: "calendar",
    description: "Manage calendar events: list, create, get, update, or delete",
    inputSchema: {
      type: "object",
      properties: {
        operation: { 
          type: "string", 
          enum: ["list", "create", "find", "get", "update", "delete"],
          description: "The operation to perform" 
        },
        // List parameters
        startDateTime: { type: "string", description: "Start date/time filter in ISO format (for list)" },
        endDateTime: { type: "string", description: "End date/time filter in ISO format (for list)" },
        maxResults: { type: "number", description: "Maximum number of results (default: 10)" },
        // Create parameters
        subject: { type: "string", description: "Event subject (for create/update)" },
        content: { type: "string", description: "Event body content (HTML or plain text — normalized server-side via renderOutbound)" },
        start: { type: "string", description: "Start date/time in ISO format (for create/update)" },
        end: { type: "string", description: "End date/time in ISO format (for create/update)" },
        location: { type: "string", description: "Event location (for create/update)" },
        attendees: {
          type: "array",
          items: {
            anyOf: [
              { type: "string", description: "Email address; invited as required" },
              {
                type: "object",
                properties: {
                  email: { type: "string", description: "Attendee email address" },
                  type: { type: "string", enum: ["required", "optional", "resource"], description: "Default required. On update with attendeeMode add, an explicit type changes the type of someone already invited (RSVP kept)." },
                  name: { type: "string", description: "Display name (optional)" }
                },
                required: ["email"]
              }
            ]
          },
          description: "Attendees (for create/find/update): each is an email string (required) or {email, type: 'required'|'optional'|'resource', name?}. On update, adds to the existing roster without cancelling the event — see attendeeMode."
        },
        applyToOccurrence: {
          type: "boolean",
          description: "Update only this single date of a recurring series. Default false: an attendee change on a recurring event resolves to the series master and applies to every occurrence. Set true only when one date should differ from the rest."
        },
        attendeeMode: {
          type: "string",
          enum: ["add", "remove", "replace"],
          description: "How update applies attendees: 'add' (default) merges with the existing roster, keeping current attendees and their RSVP status; 'remove' drops the listed people; 'replace' overwrites the whole roster. Use 'add' to invite someone to a recurring series without delete+recreate."
        },
        meetingDurationMinutes: {
          type: "number",
          description: "Duration in minutes for findMeetingTimes slots (default 30)"
        },
        meetingDuration: {
          type: "string",
          description: "ISO 8601 duration string for findMeetingTimes (takes precedence over meetingDurationMinutes)"
        },
        timeConstraint: {
          type: "object",
          description: "Time window for findMeetingTimes: {timeSlots: [{start: {dateTime, timeZone}, end: {dateTime, timeZone}}], activityDomain?: 'work'|'personal'|'unrestricted'}. Graph's `timeSlots` and lowercase `timeslots` are both accepted. Any other shape returns an error. Without it, Graph defaults to working hours (to 17:00), so pass activityDomain 'unrestricted' to search outside them.",
          properties: {
            timeSlots: { type: "array", items: { type: "object" } },
            timeslots: { type: "array", items: { type: "object" } },
            activityDomain: { type: "string", enum: ["work", "personal", "unrestricted"] }
          }
        },
        maxCandidates: {
          type: "number",
          description: "Limit the number of suggestions returned by findMeetingTimes"
        },
        isOrganizerOptional: {
          type: "boolean",
          description: "Treat the organizer as optional for availability search"
        },
        returnSuggestionReasons: {
          type: "boolean",
          description: "Include the suggestionReason field in the findMeetingTimes response"
        },
        meetingLocation: {
          type: "string",
          description: "Preferred meeting location to seed findMeetingTimes"
        },
        isOnlineMeeting: { type: "boolean", description: "Create as Teams meeting (for create/update)" },
        // Recurrence parameters (for create)
        recurrence: {
          type: "object",
          description: "Recurrence pattern and range for recurring events",
          properties: {
            pattern: {
              type: "object",
              properties: {
                type: { 
                  type: "string", 
                  enum: ["daily", "weekly", "absoluteMonthly", "relativeMonthly", "absoluteYearly", "relativeYearly"],
                  description: "Recurrence pattern type" 
                },
                interval: { type: "number", description: "Interval between occurrences" },
                daysOfWeek: { 
                  type: "array", 
                  items: { type: "string" },
                  description: "Days of week for weekly pattern (e.g., ['monday', 'wednesday'])" 
                },
                dayOfMonth: { type: "number", description: "Day of month for absoluteMonthly pattern" },
                month: { type: "number", description: "Month for yearly patterns (1-12)" },
                firstDayOfWeek: { type: "string", description: "First day of week (default: sunday)" },
                index: { 
                  type: "string",
                  enum: ["first", "second", "third", "fourth", "last"],
                  description: "Week index for relativeMonthly pattern" 
                }
              }
            },
            range: {
              type: "object",
              properties: {
                type: { 
                  type: "string", 
                  enum: ["endDate", "noEnd", "numbered"],
                  description: "Recurrence range type" 
                },
                startDate: { type: "string", description: "Start date in YYYY-MM-DD format" },
                endDate: { type: "string", description: "End date in YYYY-MM-DD format (for endDate type)" },
                numberOfOccurrences: { type: "number", description: "Number of occurrences (for numbered type)" },
                recurrenceTimeZone: { type: "string", description: "Time zone for recurrence (default: UTC)" }
              }
            }
          }
        },
        // Get/Update/Delete parameters
        eventId: { type: "string", description: "Event ID (for get/update/delete)" },
        // Delete parameters
        sendCancellations: { type: "boolean", description: "Send cancellation notices (default: true)" }
      },
      required: ["operation"]
    },
    handler: safeTool('calendar', handleCalendar)
  }
];

module.exports = { calendarTools };
