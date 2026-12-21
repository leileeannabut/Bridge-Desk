/**
 * roles.js — the one list of role groups, shared by run.js and worker.js.
 * ---------------------------------------------------------------------------
 * `category` is the specific job type (Executive Assistant, SEO Specialist...).
 * `role_group` is the broader group trainees filter and match by.
 * A new category in run.js needs a line here, or it lands in "Other".
 */
export const ROLE_GROUPS = [
  'VA & Data Entry',
  'General Admin',
  'Executive & Personal Assistant',
  'Legal',
  'Customer Support',
  'Bookkeeping',
  'Social Media & Creative',
  'Copywriting & Content',
  'Sales Support',
  'Recruitment',
  'Training',
];

const GROUP_OF = {
  'Virtual Assistant': 'VA & Data Entry',
  'Data Entry Specialist': 'VA & Data Entry',
  'Transcriptionist': 'VA & Data Entry',
  'E-commerce Assistant': 'VA & Data Entry',
  'Administrative Assistant': 'General Admin',
  'Project Coordinator': 'General Admin',
  'Executive Assistant': 'Executive & Personal Assistant',
  'Personal Assistant': 'Executive & Personal Assistant',
  'Legal Assistant': 'Legal',
  'Customer Support': 'Customer Support',
  'Bookkeeping Assistant': 'Bookkeeping',
  'Social Media Manager': 'Social Media & Creative',
  'Community Manager': 'Social Media & Creative',
  'Graphic Designer': 'Social Media & Creative',
  'Video Editor': 'Social Media & Creative',
  'Podcast Manager': 'Social Media & Creative',
  'Content Writer': 'Copywriting & Content',
  'SEO Specialist': 'Copywriting & Content',
  'Email Marketing Specialist': 'Copywriting & Content',
  'Sales Support': 'Sales Support',
  'Appointment Setter': 'Sales Support',
  'Lead Generation Specialist': 'Sales Support',
  'Recruitment': 'Recruitment',
  'Training': 'Training',
};

export const groupOf = (category) => GROUP_OF[category] || 'Other';
